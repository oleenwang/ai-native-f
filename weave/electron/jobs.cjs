// 耐久任务日志（durable jobs）。
//
// 为什么需要它：建索引、批量重命名、大文件复制这些操作原来都是「发出去等回来」——
// 没有进度、不能取消，进程一崩就什么都不知道，下次只能从头再来。任务日志把
// 「正在做什么、做到哪、结果如何」落盘，让界面在刷新、切换目录、甚至重启之后
// 仍然能如实回答这些问题。
//
// 和 undo-log.cjs 的分工：undo.log 记的是**已经发生的文件操作**（为了撤销），
// jobs.jsonl 记的是**正在发生/刚结束的长操作**（为了显示进度与结果）。不要混在
// 一起：把运行中的进度写进撤销历史，会让「可撤销」列表里出现一堆还没做完的事。
//
// 存放位置：`<userData>/jobs/jobs.jsonl`，全局一份。任务本来就是跨目录的
// （一次批量重命名可以横跨几个目录），按目录各存一份只会在切换目录时丢进度。
//
// 落盘方式：**整份原子重写**（临时文件 + rename），而不是追加。
//   - 追加写会让「更新进度」变成一条又一条增量，读取方还得自己折叠，崩溃时更容易
//     出现半条记录；
//   - 任务数量有上限（MAX_ENTRIES），整份重写的成本可以忽略；
//   - rename 是原子的：任何时刻 jobs.jsonl 要么是上一版，要么是新版，不会有半截
//     JSON 成为下一次启动的输入。
//
// 崩溃恢复：启动时（configure）把上次仍是 running 的任务标成 interrupted，并在
// message 里如实说明「上次没跑完」。**绝不能假装它还在跑**——用户看到一条永远停在
// 37% 的进度条，会比看到「上次被中断」更困惑，也会让新操作误以为还有旧任务占着。
//
// 取消语义：cancelJob 只**设置取消标记**，不杀线程、不删文件。真正决定何时停的是
// 执行方：它轮询 isCancelled(id)，自己找安全的停止点，然后调用 markCancelled 把
// 结果落成终态。为什么不强杀：强杀可能留下写了一半的文件/索引，把「用户点了取消」
// 变成一次数据损坏。本模块只负责把意图和结果记清楚。
//
// 纯 Node：不 require('electron')。这样它能脱离桌面壳单测（tools/verify-jobs.mjs），
// 主进程之外将来也能复用同一套语义。

const fs = require('node:fs')
const path = require('node:path')

/** 任务日志文件名；与目录一起由 configure 指定。 */
const JOBS_FILE = 'jobs.jsonl'

/** 最多保留这么多条；超出丢弃最旧的（按 seq）。 */
const MAX_ENTRIES = 200

/**
 * 终态。进入终态后不能再 update/finish/fail/cancel —— 一个任务的结果只写一次，
 * 否则「已完成」可能被后来的进度更新覆盖回「进行中」，那是日志在撒谎。
 */
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'interrupted'])

/** 由主进程在启动时调用一次，传应用自己的 userData 目录。 */
let ROOT = null

/** id → job。加载后常驻内存；写操作同步落盘。 */
let jobs = new Map()

/** 单调递增序号：同一毫秒创建的任务也能稳定排序（新的大）。 */
let seq = 0

/** 是否已经 configure 过。和 undo-log 一样，未初始化时调用要立刻报错。 */
let ready = false

function requireReady() {
  if (!ready || !ROOT) throw new Error('任务日志还没初始化（缺少 configure 调用）')
  return ROOT
}

function jobsPath() {
  return path.join(requireReady(), JOBS_FILE)
}

function nowIso() {
  return new Date().toISOString()
}

function makeId() {
  return `j-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 只把已知状态当成有效状态；坏行/旧格式不允许把非法状态带进内存。 */
function isKnownStatus(status) {
  return status === 'running' || TERMINAL.has(status)
}

function toCount(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0
}

/**
 * 从磁盘读出来的原始对象整理成内存形状。
 *
 * 一行坏掉只丢那一行：手工编辑或半截写入不该让整份任务历史消失。和 undo-log
 * 的选择一致，因为理由相同——用户会问「我明明跑过，为什么列表是空的」。
 */
function normalize(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.id !== 'string' || !raw.id) return null
  if (typeof raw.kind !== 'string' || !raw.kind) return null
  if (!isKnownStatus(raw.status)) return null

  const createdAt = typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
    ? new Date(raw.createdAt).toISOString()
    : nowIso()
  const updatedAt = typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
    ? new Date(raw.updatedAt).toISOString()
    : createdAt

  const total = toCount(raw.total)
  let done = toCount(raw.done)
  if (total > 0 && done > total) done = total

  const job = {
    id: raw.id,
    // 序号只用于排序；文件里没有（旧格式）时按读入顺序补一个，保证稳定。
    seq: Number.isFinite(Number(raw.seq)) ? Math.trunc(Number(raw.seq)) : 0,
    kind: raw.kind,
    title: (typeof raw.title === 'string' ? raw.title.trim() : '') || raw.kind,
    status: raw.status,
    total,
    done,
    phase: typeof raw.phase === 'string' ? raw.phase : '',
    detail: typeof raw.detail === 'string' ? raw.detail : '',
    // 数组也算 object，但它不是"键值对集合"；和 createJob 的判断保持一致，
    // 否则同一个字段在写入路径和读回路径上有两种语义。
    meta: raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {},
    cancelRequested: raw.cancelRequested === true,
    message: typeof raw.message === 'string' ? raw.message : '',
    error: typeof raw.error === 'string' ? raw.error : '',
    createdAt,
    updatedAt,
    finishedAt: typeof raw.finishedAt === 'string' && !Number.isNaN(Date.parse(raw.finishedAt))
      ? new Date(raw.finishedAt).toISOString()
      : null,
  }
  return job
}

/**
 * 加载磁盘上的日志，并做崩溃恢复。
 *
 * running → interrupted 是这一步唯一的改写：重启之后没有任何执行方还在为旧任务
 * 干活，继续显示 running 就是在编造。「曾请求取消但没确认」的也一并标成中断，
 * 因为执行方没有机会调用 markCancelled，不能替它说「已取消」。
 */
function load() {
  jobs = new Map()
  seq = 0

  const file = jobsPath()
  if (!fs.existsSync(file)) return

  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return
  }

  let recovered = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue // 坏行跳过，保留其余历史
    }
    const job = normalize(parsed)
    if (!job) continue

    // 文件里没有 seq 的旧记录：按读入顺序补号（文件本来就是旧→新写的）。
    if (!job.seq) job.seq = seq + 1
    seq = Math.max(seq, job.seq)

    if (job.status === 'running') {
      job.status = 'interrupted'
      job.finishedAt = nowIso()
      job.updatedAt = job.finishedAt
      job.message = job.cancelRequested
        ? '上次运行被中断（取消请求还没确认，进程就退出了），已标记为中断'
        : '上次运行没跑完（应用退出或崩溃），已标记为中断，不是仍在运行'
      recovered = true
    }
    jobs.set(job.id, job)
  }

  // 恢复改写要立刻落盘：否则下一次读取仍然会看到 running，而那个执行方已经不存在了。
  if (recovered) {
    try {
      persist()
    } catch {
      /* 写不进去也不能阻止应用启动；内存里已经如实是 interrupted */
    }
  }
}

/** 丢掉超出上限的最旧任务（按 seq）。 */
function trim() {
  if (jobs.size <= MAX_ENTRIES) return
  const ordered = [...jobs.values()].sort((a, b) => a.seq - b.seq)
  const excess = jobs.size - MAX_ENTRIES
  for (let index = 0; index < excess; index += 1) jobs.delete(ordered[index].id)
}

/**
 * 整份原子重写。
 *
 * 临时文件带 pid：两个进程同时写同一份日志时至少不会互相踩临时文件（最终仍是
 * 后写的赢；本应用只有一个主进程，这里只是防御性处理）。
 */
function persist() {
  const root = requireReady()
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, JOBS_FILE)
  const temporary = `${file}.tmp-${process.pid}`
  const ordered = [...jobs.values()].sort((a, b) => a.seq - b.seq)
  const body = ordered.map((job) => JSON.stringify(job)).join('\n')
  fs.writeFileSync(temporary, body ? `${body}\n` : '', 'utf8')
  fs.renameSync(temporary, file)
}

/** 对外返回副本：调用方改返回值不该偷偷改到内存里的任务。 */
function clone(job) {
  if (!job) return null
  return { ...job, meta: job.meta && typeof job.meta === 'object' ? { ...job.meta } : {} }
}

/**
 * 初始化任务日志，并完成一次崩溃恢复。
 *
 * 重复调用会**重新从磁盘加载**：验收脚本用它模拟「重启」，主进程只在启动时调一次。
 *
 * @param {string} root 例如 path.join(app.getPath('userData'), 'jobs')
 */
function configure(root) {
  const text = String(root ?? '').trim()
  if (!text) throw new Error('任务日志的存放目录不能为空')
  ROOT = text
  ready = true
  load()
}

/**
 * 创建一个任务并立刻落盘。
 *
 * @param {{ kind: string, title?: string, total?: number, meta?: object }} input
 * @returns {string} 任务 id。调用方把它交给执行流程，用来 update/finish/cancel。
 */
function createJob(input = {}) {
  requireReady()
  const kind = String(input.kind ?? '').trim()
  if (!kind) throw new Error('任务类型 kind 不能为空')

  const total = toCount(input.total)
  const title = String(input.title ?? '').trim() || kind
  const at = nowIso()
  const job = {
    id: makeId(),
    seq: ++seq,
    kind,
    title,
    status: 'running',
    total,
    done: 0,
    phase: '',
    detail: '',
    meta: input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta) ? { ...input.meta } : {},
    cancelRequested: false,
    message: '',
    error: '',
    createdAt: at,
    updatedAt: at,
    finishedAt: null,
  }

  jobs.set(job.id, job)
  trim()
  persist()
  return job.id
}

/**
 * 更新进度/阶段/说明。终态或未知 id 返回 null（调用方可以安全忽略）。
 *
 * done 会被夹在 [0, total]；total 为 0 表示「总量未知」，此时进度条由界面显示为
 * 不确定态，而不是假装 0/0 已完成。
 *
 * @param {string} id
 * @param {{ done?: number, phase?: string, detail?: string }} patch
 */
function updateJob(id, patch = {}) {
  requireReady()
  const job = jobs.get(String(id ?? ''))
  if (!job || TERMINAL.has(job.status)) return null

  if (patch.done !== undefined) {
    let done = toCount(patch.done)
    if (job.total > 0 && done > job.total) done = job.total
    if (done < job.done) done = job.done // 进度只前进：倒退会让人以为任务重来了
    job.done = done
  }
  if (patch.phase !== undefined) job.phase = String(patch.phase ?? '')
  if (patch.detail !== undefined) job.detail = String(patch.detail ?? '')

  job.updatedAt = nowIso()
  persist()
  return clone(job)
}

/**
 * 标记任务成功结束。
 *
 * @param {string} id
 * @param {{ ok?: boolean, message?: string }} [result]
 */
function finishJob(id, result = {}) {
  requireReady()
  const job = jobs.get(String(id ?? ''))
  if (!job || TERMINAL.has(job.status)) return null

  const ok = result.ok !== false
  const message = String(result.message ?? '')
  job.status = ok ? 'done' : 'failed'
  job.message = message
  if (!ok) job.error = job.error || message || '任务失败'
  if (ok && job.total > 0) job.done = job.total
  job.cancelRequested = job.cancelRequested === true
  job.finishedAt = nowIso()
  job.updatedAt = job.finishedAt
  persist()
  return clone(job)
}

/**
 * 标记任务失败。error 可以是 Error / 字符串 / 任意值。
 *
 * 失败必须留下可读原因：只有 status 没有 error 的日志，过一天就没人知道为什么
 * 失败了，用户也拿不到可以搜索的线索。
 */
function failJob(id, error) {
  requireReady()
  const job = jobs.get(String(id ?? ''))
  if (!job || TERMINAL.has(job.status)) return null

  const message = error instanceof Error ? error.message : String(error ?? '')
  job.status = 'failed'
  job.error = message || '任务失败（没有拿到错误信息）'
  job.message = `失败：${job.error}`
  job.finishedAt = nowIso()
  job.updatedAt = job.finishedAt
  persist()
  return clone(job)
}

/**
 * 请求取消：只设置标记，不动执行方的线程。
 *
 * 状态保持 running、并带上 cancelRequested=true —— 这是诚实的：取消**请求**已经
 * 发出，但任务还没有真正停下。执行方轮询 isCancelled() 找到安全点后调用
 * markCancelled() 落成终态。
 *
 * @returns {{ ok: boolean, job?: object, error?: string, note?: string }}
 */
function cancelJob(id) {
  requireReady()
  const job = jobs.get(String(id ?? ''))
  if (!job) return { ok: false, error: '没有找到这个任务' }
  if (TERMINAL.has(job.status)) {
    return { ok: false, error: '任务已经结束，不能再取消', job: clone(job) }
  }
  if (job.cancelRequested) {
    return { ok: true, job: clone(job), note: '取消请求已经发出，正在等待执行方停下' }
  }

  job.cancelRequested = true
  job.updatedAt = nowIso()
  persist()
  return { ok: true, job: clone(job), note: '取消请求已发出，等待执行方在安全点停下' }
}

/**
 * 执行方确认「我已经停下了」。由轮询到取消标记的一方调用。
 *
 * 与 cancelJob 分开的原因：只有执行方知道自己确实没在写文件了。提前把状态写成
 * cancelled，等于替一个可能还在写盘的线程宣布它停了。
 *
 * @param {string} id
 * @param {string} [message]
 */
function markCancelled(id, message = '') {
  requireReady()
  const job = jobs.get(String(id ?? ''))
  if (!job || TERMINAL.has(job.status)) return null

  job.status = 'cancelled'
  job.cancelRequested = true
  job.message = String(message ?? '').trim() || '已取消'
  job.finishedAt = nowIso()
  job.updatedAt = job.finishedAt
  persist()
  return clone(job)
}

/**
 * 执行方轮询用：现在该不该停？
 *
 * 只在「取消请求已发出且任务还在跑」时返回 true。任务结束后返回 false，避免
 * 执行方在已经收尾之后再走一遍取消流程。
 */
function isCancelled(id) {
  if (!ready) return false
  const job = jobs.get(String(id ?? ''))
  return Boolean(job && job.status === 'running' && job.cancelRequested)
}

function getJob(id) {
  if (!ready) return null
  return clone(jobs.get(String(id ?? '')))
}

/**
 * 列出最近的任务，新的在前。
 *
 * 包含所有状态：面板要能解释「上次为什么失败/中断」，把终态藏起来只会让人以为什么
 * 都没发生。
 *
 * @param {number} [limit]
 * @returns {object[]}
 */
function listJobs(limit = 50) {
  if (!ready) return []
  const max = Math.max(1, Math.min(MAX_ENTRIES, Number.isFinite(limit) ? Math.trunc(limit) : 50))
  return [...jobs.values()]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, max)
    .map(clone)
}

module.exports = {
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
}
