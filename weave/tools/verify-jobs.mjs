// 耐久任务（durable jobs）的验收。
//
// 这个套件是**纯 Node**：直接测 electron/jobs.cjs，不启动 Electron。任务的状态机
// 与落盘逻辑都在那个文件里（不 require('electron')），所以它可以在几秒内反复跑。
//
// 重点验四件事：
//   1. 状态机：创建 → 更新 → 完成/失败；终态之后不能再被改写。
//   2. 取消：cancelJob 只设置标记（任务仍是 running），执行方轮询 isCancelled 后
//      调用 markCancelled 才落成终态 —— 不许提前宣布"已取消"。
//   3. 持久化：jobs.jsonl 真的写出来了，整份重写是原子的（不留 .tmp），坏行只丢
//      那一行。
//   4. 重启：configure 同一个目录模拟重启，上次还在 running 的任务必须变成
//      interrupted 并如实说明"上次没跑完"，已完成的结果原样保留。
//
//   node tools/verify-jobs.mjs
//
// 退出码即结论：全过 0，有失败 1。

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const {
  configure,
  createJob,
  updateJob,
  finishJob,
  failJob,
  cancelJob,
  markCancelled,
  isCancelled,
  getJob,
  listJobs,
  MAX_ENTRIES,
} = require('../electron/jobs.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const outDir = path.join(weaveRoot, 'shots')
const root = path.join(outDir, `.jobs-verify-${process.pid}`)

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 每个分组一个独立的 store，避免上一组的任务影响 list 顺序断言。 */
function useStore(name) {
  const store = resetDir(path.join(root, name))
  configure(store)
  return { dir: store, log: path.join(store, 'jobs.jsonl') }
}

function readLines(file) {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** 读回磁盘上的任务记录，确认断言的是"真的写下去了"而不是内存里的对象。 */
function readJobs(file) {
  const rows = []
  for (const line of readLines(file)) {
    try {
      rows.push(JSON.parse(line))
    } catch {
      /* 坏行不参与这里的断言 */
    }
  }
  return rows
}

fs.mkdirSync(outDir, { recursive: true })
resetDir(root)

/* --------------------------------------------------------------------------
 * 1. 创建 / 更新 / 完成 / 排序
 * ------------------------------------------------------------------------ */

const main = useStore('store-main')
const core = resetDir(path.join(root, 'core'))

const firstId = createJob({
  kind: 'index',
  title: '建立索引 · core',
  total: 3,
  meta: { folder: core },
})
const first = getJob(firstId)
check(
  'createJob 返回可用的 id，任务初始为 running',
  typeof firstId === 'string' && firstId.startsWith('j-') && first?.status === 'running',
  firstId,
)
check(
  '任务带 kind / title / total / done / meta / createdAt 字段',
  first?.kind === 'index' &&
    first?.title === '建立索引 · core' &&
    first?.total === 3 &&
    first?.done === 0 &&
    first?.meta?.folder === core &&
    Number.isFinite(Date.parse(first?.createdAt ?? '')),
  `${first?.kind} ${first?.done}/${first?.total}`,
)
check(
  '任务初始没有 finishedAt，也没有取消标记',
  first?.finishedAt === null && first?.cancelRequested === false,
  String(first?.finishedAt),
)

// 进度只前进，且被夹在 [0, total]
const updated = updateJob(firstId, { done: 1, phase: '切分正文', detail: 'doc-1.txt' })
check(
  'updateJob 写入进度 / 阶段 / 说明',
  updated?.done === 1 && updated?.phase === '切分正文' && updated?.detail === 'doc-1.txt',
  `${updated?.done} @ ${updated?.phase}`,
)
const clamped = updateJob(firstId, { done: 99 })
check('updateJob 把 done 夹在 total 以内', clamped?.done === 3, String(clamped?.done))
const backwards = updateJob(firstId, { done: 1 })
check('进度不倒退（避免界面显示任务重来）', backwards?.done === 3, String(backwards?.done))

check('未知 id 的 updateJob 返回 null（调用方可安全忽略）', updateJob('j-missing', { done: 1 }) === null)
check('未知 id 的 getJob 返回 null', getJob('j-missing') === null)
check('未知 id 的 isCancelled 返回 false', isCancelled('j-missing') === false)

// 新的在前
const secondId = createJob({ kind: 'copy', title: '复制大文件', total: 100 })
const thirdId = createJob({ kind: 'rename', title: '批量重命名', total: 5 })
const listed = listJobs(10)
check(
  'listJobs 新的在前',
  listed.length === 3 && listed[0].id === thirdId && listed[1].id === secondId && listed[2].id === firstId,
  listed.map((job) => job.title).join(' , '),
)
check('listJobs 支持 limit', listJobs(2).length === 2)

const finished = finishJob(thirdId, { ok: true, message: '索引完成：3 篇文档' })
check(
  'finishJob 落成 done，并把 done 补到 total',
  finished?.status === 'done' && finished?.done === 5 && Number.isFinite(Date.parse(finished?.finishedAt ?? '')),
  `${finished?.status} ${finished?.done}/${finished?.total}`,
)
check('finishJob 保留给用户看的 message', /索引完成/.test(finished?.message ?? ''), finished?.message)
check('已完成的任务不能再 update', updateJob(thirdId, { done: 1 }) === null)
check('已完成的任务不能重复 finish', finishJob(thirdId, { ok: true }) === null)

/* --------------------------------------------------------------------------
 * 2. 失败必须留下可读原因
 * ------------------------------------------------------------------------ */

const failId = createJob({ kind: 'copy', title: '复制 4GB 视频', total: 0 })
const failed = failJob(failId, new Error('磁盘已满'))
check(
  'failJob 落成 failed，并记录错误原文',
  failed?.status === 'failed' && failed?.error === '磁盘已满' && /失败/.test(failed?.message ?? ''),
  `${failed?.error}`,
)
check('失败的任务不能重复 fail', failJob(failId, new Error('again')) === null)
check('失败的任务不能 update', updateJob(failId, { done: 1 }) === null)

const partialId = createJob({ kind: 'rename', title: '批量重命名', total: 2 })
const partial = finishJob(partialId, { ok: false, message: '2 项里有 1 项改名失败' })
check(
  'finishJob({ok:false}) 也落成 failed（不是假装完成）',
  partial?.status === 'failed' && /改名失败/.test(partial?.error ?? ''),
  partial?.error,
)
check('未知 id 的 failJob / finishJob 返回 null', failJob('j-missing', 'x') === null && finishJob('j-missing') === null)

/* --------------------------------------------------------------------------
 * 3. 取消：只设置标记，执行方确认后才算取消
 * ------------------------------------------------------------------------ */

const cancelId = createJob({ kind: 'rename', title: '批量重命名 · 200 项', total: 200 })
updateJob(cancelId, { done: 40, phase: '重命名第 41 项' })
check('未知 id 的 cancelJob 被拒绝', cancelJob('j-missing').ok === false)

const cancelResult = cancelJob(cancelId)
const afterCancel = getJob(cancelId)
check(
  'cancelJob 只设置 cancelRequested，任务仍是 running（不提前宣布已取消）',
  cancelResult.ok === true && afterCancel?.cancelRequested === true && afterCancel?.status === 'running',
  `${afterCancel?.status} cancelRequested=${afterCancel?.cancelRequested}`,
)
check('执行方轮询 isCancelled 返回 true', isCancelled(cancelId) === true)
check('cancelResult 告诉调用方"等待执行方停下"', typeof cancelResult.note === 'string' && cancelResult.note.length > 0, cancelResult.note)
check('重复 cancelJob 是幂等的', cancelJob(cancelId).ok === true)

const onDisk = readJobs(main.log).find((job) => job.id === cancelId)
check(
  '取消标记已落盘（重启前都能查到）',
  onDisk?.cancelRequested === true && onDisk?.status === 'running',
  `${onDisk?.status} cancelRequested=${onDisk?.cancelRequested}`,
)

// 执行方在安全点停下
let processed = 0
while (!isCancelled(cancelId) && processed < 200) processed += 1
const cancelled = markCancelled(cancelId, `已取消：已处理 ${processed} 项`)
check(
  'markCancelled 落成 cancelled（执行方确认停下）',
  cancelled?.status === 'cancelled' && Number.isFinite(Date.parse(cancelled?.finishedAt ?? '')),
  `${cancelled?.status} ${cancelled?.message}`,
)
check('停止后 isCancelled 返回 false（不再要求执行方收尾）', isCancelled(cancelId) === false)
check('已结束的任务不能再取消', cancelJob(cancelId).ok === false)
check('已取消的任务不能再 update', updateJob(cancelId, { done: 1 }) === null)

/* --------------------------------------------------------------------------
 * 4. 持久化与重启：上次没跑完 → interrupted
 * ------------------------------------------------------------------------ */

const restart = useStore('store-restart')

const doneId = createJob({ kind: 'index', title: '上次成功的建索引', total: 10 })
finishJob(doneId, { ok: true, message: '索引完成：10 篇文档' })

const crashId = createJob({ kind: 'copy', title: '复制到一半的任务', total: 100 })
updateJob(crashId, { done: 37, phase: '复制第 38 个文件' })

const cancelCrashId = createJob({ kind: 'rename', title: '取消后立刻崩溃的任务', total: 20 })
cancelJob(cancelCrashId)

check('jobs.jsonl 真的写出来了', fs.existsSync(restart.log) && readLines(restart.log).length === 3, `${readLines(restart.log).length} 行`)
check(
  '每行都是可解析的 JSON（整份重写，不是半截记录）',
  readJobs(restart.log).length === 3,
)
check(
  '重写后不留下临时文件（rename 是原子的）',
  fs.readdirSync(restart.dir).every((name) => !name.includes('.tmp')),
  fs.readdirSync(restart.dir).join(', '),
)

// 模拟重启：重新 configure 同一个目录（主进程启动时也只调一次 configure）
configure(restart.dir)

const recoveredDone = getJob(doneId)
const recoveredCrash = getJob(crashId)
const recoveredCancel = getJob(cancelCrashId)
check(
  '重启后已完成的任务原样保留',
  recoveredDone?.status === 'done' && /索引完成/.test(recoveredDone?.message ?? ''),
  recoveredDone?.status,
)
check(
  '重启后上次还在 running 的任务标成 interrupted',
  recoveredCrash?.status === 'interrupted' && Number.isFinite(Date.parse(recoveredCrash?.finishedAt ?? '')),
  `${recoveredCrash?.status} @ ${recoveredCrash?.finishedAt}`,
)
check(
  'interrupted 如实说明"上次没跑完"，且保留最后进度',
  /没跑完|中断/.test(recoveredCrash?.message ?? '') && recoveredCrash?.done === 37,
  recoveredCrash?.message,
)
check(
  '重启后 interrupted 任务不会被误认为在跑（isCancelled 与 update 都拒绝）',
  isCancelled(crashId) === false && updateJob(crashId, { done: 50 }) === null,
)
check(
  '曾请求取消但没确认的，重启后也标成 interrupted（不替执行方说已取消）',
  recoveredCancel?.status === 'interrupted' && /取消/.test(recoveredCancel?.message ?? ''),
  recoveredCancel?.message,
)
check(
  '重启后的持久化也写了 interrupted（下次读到的不是 running）',
  readJobs(restart.log).find((job) => job.id === crashId)?.status === 'interrupted',
)

const restartedList = listJobs(10)
check(
  '重启后 listJobs 仍按新的在前，且三种终态都在',
  restartedList.length === 3 &&
    restartedList[0].id === cancelCrashId &&
    restartedList[1].id === crashId &&
    restartedList[2].id === doneId,
  restartedList.map((job) => job.status).join(' , '),
)

check('configure 空目录被拒绝', (() => {
  try {
    configure('')
    return false
  } catch {
    return true
  }
})())

/* --------------------------------------------------------------------------
 * 5. 坏行、上限、整体重写的边界
 * ------------------------------------------------------------------------ */

const edge = useStore('store-edge')
fs.appendFileSync(edge.log, 'not-json\n', 'utf8')
fs.appendFileSync(edge.log, `${JSON.stringify({ id: 'j-bad-status', kind: 'index', status: 'weird' })}\n`, 'utf8')
const edgeId = createJob({ kind: 'index', title: '好任务', total: 1 })
configure(edge.dir)
check(
  '坏行/未知状态只丢那一行，不拖垮整份任务历史',
  listJobs(10).length === 1 && getJob(edgeId)?.title === '好任务',
  `${listJobs(10).length} 条`,
)
check('坏行被丢掉后不会写回磁盘', !readLines(edge.log).includes('not-json'))

const cap = useStore('store-cap')
let lastId = ''
for (let index = 0; index < MAX_ENTRIES + 5; index += 1) {
  lastId = createJob({ kind: 'index', title: `任务-${index}`, total: 1 })
}
const capList = listJobs(1000)
const capLines = readLines(cap.log)
check(
  `上限 ${MAX_ENTRIES} 条，超出丢弃最旧`,
  capList.length === MAX_ENTRIES && capList[0].id === lastId && !capList.some((job) => job.title === '任务-0'),
  `${capList.length} 条，最新 ${capList[0]?.title}`,
)
check('jobs.jsonl 物理上也只保留上限条数', capLines.length === MAX_ENTRIES, `${capLines.length} 行`)

check('createJob 缺少 kind 时被拒绝', (() => {
  try {
    createJob({ title: '没有类型' })
    return false
  } catch {
    return true
  }
})())

/* -------------------------------------------------------------------------- */

// 清掉本次的临时目录，不给下一轮留脏状态。
try {
  fs.rmSync(root, { recursive: true, force: true })
} catch {
  /* 文件仍被占用时留给系统临时目录，不影响结论 */
}

const failedChecks = results.filter((item) => !item.ok)
if (failedChecks.length) {
  console.error('\nfailed checks:')
  for (const item of failedChecks) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failedChecks.length}/${results.length} jobs checks passed`)
process.exit(failedChecks.length ? 1 : 0)
