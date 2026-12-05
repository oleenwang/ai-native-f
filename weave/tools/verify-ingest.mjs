// M6 本地摄入管道验收：纯 Node，不启动 Electron。
//
// 覆盖摄入这一层最容易出错的几件事：
//   1. 幂等：连续两次扫描，第二次必须零差异、零新事件。这是轮询能安全反复跑的
//      前提，也是这份验收里最重要的一条。
//   2. 差异判断：改内容（size 变）、只改 mtime（size 不变）、删除，三种都要认得出。
//   3. 删除是墓碑：投影里 deleted:true，事件日志留痕，检索默认过滤、includeDeleted 可找回。
//   4. 并发：同一文件夹的两次扫描必须串行，事件不能重复；轮询用 busy 跳过而不是堆积。
//   5. 轮询：有变化才回调，stop() 之后绝不再触发、也不再写事件。
//
//   node tools/verify-ingest.mjs
//
// 退出码即结论：全过 0，有失败 1。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ingest = require('../electron/ingest.cjs')
const eventsLog = require('../electron/events-log.cjs')
const folderCore = require('../electron/folder-core.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const ingestSource = fs.readFileSync(path.join(here, '..', 'electron', 'ingest.cjs'), 'utf8')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-ingest-'))

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

/** 直接读 events.log 原文，不复用被检查模块的读取逻辑。 */
function eventsOf(folder) {
  const file = path.join(folder, '.folder', 'events.log')
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

/** 直接读 projection.json 原文，断言落地形态。 */
function projectionOf(folder) {
  return JSON.parse(fs.readFileSync(path.join(folder, '.folder', 'projection.json'), 'utf8'))
}

function livePaths(folder) {
  return folderCore.listFiles(folder).map((entry) => entry.path)
}

function diffOf(result) {
  return JSON.stringify({
    created: result.created,
    updated: result.updated,
    deleted: result.deleted,
    unchanged: result.unchanged,
  })
}

async function main() {
  // ---- 场景一：首次摄入 -------------------------------------------------
  const vault = path.join(temp, 'vault')
  writeFile(path.join(vault, 'a.md'), 'alpha-1')
  writeFile(path.join(vault, 'b.md'), 'bravo-1')
  writeFile(path.join(vault, 'sub', 'c.md'), 'charlie-1')
  // node_modules 属于 search-service 的 SKIP_DIRS：知识库不该把这些垃圾算进来。
  writeFile(path.join(vault, 'node_modules', 'junk.js'), 'ignored')

  check(
    'ingest 模块导出 scanFolder / watchFolder / setWatching',
    typeof ingest.scanFolder === 'function' &&
      typeof ingest.watchFolder === 'function' &&
      typeof ingest.setWatching === 'function',
  )

  const first = await ingest.scanFolder(vault)
  check(
    '首次扫描 created=3（递归子目录，node_modules 被跳过）',
    first.ok === true &&
      first.created === 3 &&
      first.updated === 0 &&
      first.deleted === 0 &&
      first.unchanged === 0 &&
      first.scanned === 3,
    `${diffOf(first)} scanned=${first.scanned}`,
  )

  const createdEvents = eventsOf(vault)
  check(
    '事件日志落地：3 条 file.created，seq 连续 1..3',
    createdEvents.length === 3 &&
      createdEvents.every((event) => event.type === 'file.created') &&
      createdEvents.map((event) => event.seq).join(',') === '1,2,3',
    createdEvents.map((event) => `${event.seq}:${event.type}`).join(' '),
  )
  check(
    '摄入写出的事件通过哈希链校验（verify ok，headSeq=3）',
    eventsLog.verify(vault).ok === true && eventsLog.verify(vault).headSeq === 3,
    `count=${eventsLog.verify(vault).count}`,
  )
  check(
    '投影里有 3 条活文件，路径是相对文件夹的正斜杠',
    JSON.stringify(livePaths(vault).sort()) === JSON.stringify(['a.md', 'b.md', 'sub/c.md']),
    livePaths(vault).join(', '),
  )

  // ---- 场景二：幂等（核心）---------------------------------------------
  const eventsBeforeSecond = eventsOf(vault).length
  const second = await ingest.scanFolder(vault)
  check(
    '连续第二次扫描零差异（幂等的核心断言）',
    second.created === 0 && second.updated === 0 && second.deleted === 0 && second.unchanged === 3,
    diffOf(second),
  )
  check(
    '幂等 = 不产生新事件：日志仍是 3 条',
    eventsOf(vault).length === eventsBeforeSecond,
    `${eventsOf(vault).length} 条`,
  )

  // ---- 场景三：改内容（size 变）----------------------------------------
  writeFile(path.join(vault, 'a.md'), 'alpha-1-改长了，size 不一样')
  const third = await ingest.scanFolder(vault)
  const updatedEvent = eventsOf(vault)[eventsOf(vault).length - 1]
  check(
    '改内容 → updated=1，其余文件 unchanged=2',
    third.created === 0 && third.updated === 1 && third.deleted === 0 && third.unchanged === 2,
    diffOf(third),
  )
  check(
    'file.updated 带 path/size/mtime，size 与磁盘一致',
    updatedEvent.type === 'file.updated' &&
      updatedEvent.payload.path === 'a.md' &&
      updatedEvent.payload.size === fs.statSync(path.join(vault, 'a.md')).size &&
      typeof updatedEvent.payload.mtime === 'number',
    JSON.stringify(updatedEvent.payload),
  )

  // ---- 场景四：只改 mtime（size 不变）----------------------------------
  const bPath = path.join(vault, 'b.md')
  const bSizeBefore = fs.statSync(bPath).size
  const touch = new Date(fs.statSync(bPath).mtimeMs + 60_000)
  fs.utimesSync(bPath, touch, touch)
  const fourth = await ingest.scanFolder(vault)
  check(
    'size 不变、只改 mtime 也能识别为 updated=1（mtime 不是唯一信号）',
    fourth.created === 0 && fourth.updated === 1 && fourth.deleted === 0 && fourth.unchanged === 2,
    `${diffOf(fourth)} sizeBefore=${bSizeBefore} sizeAfter=${fs.statSync(bPath).size}`,
  )

  const fifthNoop = await ingest.scanFolder(vault)
  check('改完之后再扫一次仍然零差异（updated 也被收敛）', fifthNoop.updated === 0 && fifthNoop.created === 0, diffOf(fifthNoop))

  // ---- 场景五：删除 → 墓碑 ---------------------------------------------
  const eventsBeforeDelete = eventsOf(vault).length
  fs.rmSync(bPath)
  const fifth = await ingest.scanFolder(vault)
  const tombstone = projectionOf(vault).files.find((entry) => entry.path === 'b.md')
  check(
    '删除文件 → deleted=1，其余两份 unchanged',
    fifth.created === 0 && fifth.updated === 0 && fifth.deleted === 1 && fifth.unchanged === 2,
    diffOf(fifth),
  )
  check(
    '删除是 tombstone：投影里 deleted:true 且带 deletedAt',
    tombstone?.deleted === true && typeof tombstone?.deletedAt === 'string',
    JSON.stringify({ deleted: tombstone?.deleted, deletedAt: tombstone?.deletedAt }),
  )
  check(
    '检索默认过滤墓碑，includeDeleted 能找回历史',
    !livePaths(vault).includes('b.md') &&
      folderCore.listFiles(vault, { includeDeleted: true }).some(
        (entry) => entry.path === 'b.md' && entry.deleted === true,
      ),
    `live=${livePaths(vault).join(',')}`,
  )
  const deleteEvent = eventsOf(vault)[eventsOf(vault).length - 1]
  check(
    'file.deleted 进日志：历史里仍留着 b.md 的原文路径，没有物理抹掉',
    deleteEvent.type === 'file.deleted' &&
      deleteEvent.payload.path === 'b.md' &&
      eventsOf(vault).length === eventsBeforeDelete + 1,
    `${deleteEvent.type} ${JSON.stringify(deleteEvent.payload)}`,
  )
  check(
    '计数自洽：created+updated+deleted+unchanged 等于投影条目数',
    fifth.created + fifth.updated + fifth.deleted + fifth.unchanged === projectionOf(vault).files.length,
    `sum=${fifth.created + fifth.updated + fifth.deleted + fifth.unchanged} entries=${projectionOf(vault).files.length}`,
  )

  const eventsBeforeFinal = eventsOf(vault).length
  const sixth = await ingest.scanFolder(vault)
  check(
    '含墓碑后再扫仍零差异：unchanged=3（2 个活文件 + 1 个墓碑）',
    sixth.created === 0 && sixth.updated === 0 && sixth.deleted === 0 && sixth.unchanged === 3,
    diffOf(sixth),
  )
  check(
    '幂等也覆盖墓碑：日志不再增长',
    eventsOf(vault).length === eventsBeforeFinal,
    `${eventsOf(vault).length} 条`,
  )

  // ---- 场景六：并发保护 -------------------------------------------------
  const concurrent = path.join(temp, 'concurrent')
  writeFile(path.join(concurrent, 'x.md'), 'x')
  writeFile(path.join(concurrent, 'y.md'), 'y')
  const [concurrentA, concurrentB] = await Promise.all([
    ingest.scanFolder(concurrent),
    ingest.scanFolder(concurrent),
  ])
  const concurrentEvents = eventsOf(concurrent)
  check(
    '并发两个 scan 被串行化：没有重复事件',
    concurrentA.ok === true &&
      concurrentB.ok === true &&
      concurrentEvents.length === 2 &&
      new Set(concurrentEvents.map((event) => event.payload.path)).size === 2,
    `events=${concurrentEvents.length} paths=${concurrentEvents.map((event) => event.payload.path).join(',')}`,
  )
  check(
    '并发时只有一次真的创建：created 合计 = 2',
    concurrentA.created + concurrentB.created === 2,
    `created=${concurrentA.created}+${concurrentB.created}`,
  )

  const busyFolder = path.join(temp, 'busy')
  writeFile(path.join(busyFolder, 'z.md'), 'z')
  const running = ingest.scanFolder(busyFolder)
  const busy = await ingest.scanFolder(busyFolder, { ifBusy: 'busy' })
  const runningResult = await running
  check(
    'ifBusy=busy：第二个请求立即返回 busy，而不是排队或并发',
    busy.ok === false && busy.busy === true && runningResult.ok === true,
    `busy=${busy.busy} first.ok=${runningResult.ok}`,
  )

  // ---- 场景七：条目上限与截断 -------------------------------------------
  const many = path.join(temp, 'many')
  for (let index = 0; index < 4; index += 1) writeFile(path.join(many, `f${index}.txt`), `n${index}`)
  const truncated = await ingest.scanFolder(many, { maxEntries: 2 })
  check(
    '超过 maxEntries 时返回 truncated 且不写满：只摄入前 2 个',
    truncated.ok === true &&
      truncated.truncated === true &&
      truncated.truncatedReason === 'entry-cap' &&
      truncated.created === 2,
    `truncated=${truncated.truncated} reason=${truncated.truncatedReason} created=${truncated.created}`,
  )
  const full = await ingest.scanFolder(many)
  check(
    '截断的扫描不做删除判定；完整扫描补齐剩下的文件',
    full.truncated === false && full.created === 2 && livePaths(many).length === 4,
    `created=${full.created} live=${livePaths(many).length}`,
  )

  // 清单不完整时，"磁盘上没有"可能只是"没扫到"，不能当删除。宁可漏报，也不写
  // 一批假墓碑——墓碑一多，检索结果就会莫名其妙地整片消失。
  fs.rmSync(path.join(many, 'f3.txt'))
  const truncatedAgain = await ingest.scanFolder(many, { maxEntries: 2 })
  check(
    '截断时即使有文件消失也不写墓碑（deleted=0）',
    truncatedAgain.truncated === true && truncatedAgain.deleted === 0,
    `truncated=${truncatedAgain.truncated} deleted=${truncatedAgain.deleted}`,
  )
  const afterMissing = await ingest.scanFolder(many)
  check(
    '完整扫描才落下墓碑：deleted=1、truncated=false',
    afterMissing.truncated === false && afterMissing.deleted === 1,
    `deleted=${afterMissing.deleted} truncated=${afterMissing.truncated}`,
  )

  // ---- 场景八：轮询 -----------------------------------------------------
  const watched = path.join(temp, 'watched')
  writeFile(path.join(watched, 'w.md'), 'w1')
  await ingest.scanFolder(watched)

  const hits = []
  const stop = ingest.watchFolder(watched, {
    intervalMs: 120,
    onChange: (change) => hits.push(change),
  })
  check(
    'watchFolder 返回 stop()，watchStatus 报告 watching:true',
    typeof stop === 'function' && ingest.watchStatus(watched).watching === true,
    `intervalMs=${ingest.watchStatus(watched).intervalMs}`,
  )

  await sleep(400)
  check('没有变化时轮询不回调、也不扫描', hits.length === 0, `${hits.length} 次回调`)

  const eventsBeforeWatch = eventsOf(watched).length
  writeFile(path.join(watched, 'w.md'), 'w1-改过一次，长度不同')
  const deadline = Date.now() + 5000
  while (hits.length === 0 && Date.now() < deadline) await sleep(100)
  check(
    '改文件后轮询发现变化并自动扫描（updated=1）',
    hits.length === 1 && hits[0].updated === 1,
    `hits=${hits.length} updated=${hits[0]?.updated}`,
  )
  check(
    '轮询触发的扫描同样写进事件日志',
    eventsOf(watched).length === eventsBeforeWatch + 1,
    `${eventsOf(watched).length} 条`,
  )

  const stoppedResult = stop()
  check(
    'stop() 之后状态是 watching:false',
    stoppedResult.watching === false && ingest.watchStatus(watched).watching === false,
  )
  const hitsAfterStop = hits.length
  const eventsAfterStop = eventsOf(watched).length
  writeFile(path.join(watched, 'w.md'), 'w1-stop 之后再改，绝不该被发现')
  await sleep(500)
  check(
    'stop 之后不再回调、也不再写事件',
    hits.length === hitsAfterStop && eventsOf(watched).length === eventsAfterStop,
    `hits=${hits.length} events=${eventsOf(watched).length}`,
  )

  // ---- 场景九：可脱离桌面壳 ---------------------------------------------
  // 先把注释剥掉再匹配：注释里写"不 require('electron')"本身不该被当成证据。
  // 真正的证据还有一条——本脚本是在纯 Node 里 require 成功的，Electron 根本不在。
  const sourceNoComments = ingestSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
  check(
    'ingest.cjs 不 require electron（verify 才能脱离 Electron 跑）',
    !/require\(\s*['"]electron['"]\s*\)/.test(sourceNoComments),
  )
  check(
    '默认轮询间隔是 5 秒，且没有用 fs.watch()',
    ingest.DEFAULTS.pollIntervalMs === 5000 && !/fs\.watch[A-Za-z]*\s*\(/.test(sourceNoComments),
    `interval=${ingest.DEFAULTS.pollIntervalMs}ms`,
  )
}

try {
  await main()
} catch (error) {
  results.push({ name: '未捕获异常', ok: false, detail: error.stack ?? error.message })
  console.error(`\n未捕获异常：${error.stack ?? error.message}`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

const passed = results.filter((result) => result.ok).length
const failed = results.filter((result) => !result.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${passed}/${results.length} ingest checks passed`)
process.exit(passed === results.length ? 0 : 1)
