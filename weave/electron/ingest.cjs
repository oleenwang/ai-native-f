// 本地摄入管道：把磁盘上的文件夹变成知识库。
//
// 为什么单独一层：folder-core 只提供"记事件 / 重建投影"的能力，events-log 只提供
// 追加与校验；没有任何东西把真实磁盘的变化喂进去，投影就永远是空的，searchFiles
// 也只能查到手工 record 的条目。这一层就是"磁盘 → 事件日志 → 可检索投影"的传送带。
//
// 四条设计原则（都是踩过坑才会这么写）：
//   1. 幂等：差异只来自"磁盘清单 vs 投影已有记录"。没有差异就不写事件、不重建。
//      连续 scan 两次，第二次必须 created=updated=deleted=0，且事件日志一行都不长。
//      幂等是这条管道能被定时器反复调用的前提；不然轮询几小时就能把日志撑爆。
//   2. 便宜地判断变化：只比 size + mtimeMs，不读文件内容。2 万文件的全量哈希会把
//      一次巡检变成一次全盘读；代价是"同大小、同 mtime 的内容替换"看不见——那属于
//      将来的内容寻址层，本层不假装已经解决。
//   3. 删除是墓碑：只追加 file.deleted，不物理删除任何东西，日志要能审计。
//   4. 轮询而不是 fs.watch：网络盘与 OneDrive 的 watcher 会漏事件、重复事件，甚至
//      在同步目录被挂载/替换后静默失效。"以为自己在盯着"比"慢 5 秒"危险得多，定时
//      比对没有这些假象。
//
// 单写者假设沿用 events-log：同一进程内用互斥锁把同一 folder 的扫描串成队列；跨进程
// 的文件锁属于能力层下一版，这里不冒充已经解决。
//
// 本文件是纯 Node（不 require('electron')），这样 tools/verify-ingest.mjs 才能脱离
// 桌面壳直接跑。

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const eventsLog = require('./events-log.cjs')
const folderCore = require('./folder-core.cjs')
// 目录黑名单与深度上限沿用搜索那一套：同一次产品里"哪些目录不值得走"只应该有一个
// 答案，否则搜索结果和知识库索引会因为两套黑名单而对不上。
const searchService = require('./search-service.cjs')

const DEFAULTS = {
  // 单次扫描最多看 2 万个文件。搜索用的是"访问节点数 20 万（含目录、命中即停）"，
  // 摄入不一样：每个条目都要进事件日志和投影，2 万文件已经是一个足够大的文件夹。
  maxEntries: 20_000,
  maxDepth: searchService.DEFAULTS.maxDepth ?? 12,
  // 轮询间隔。5 秒是"人感觉不到延迟、又不会把 IO 打满"的折中；可被调用方覆盖，
  // 测试因此不必真等 5 秒。
  pollIntervalMs: 5_000,
}

const MIN_POLL_INTERVAL_MS = 100
const MAX_POLL_INTERVAL_MS = 60_000
const MAX_DEPTH_LIMIT = 64

/** 每个 folder 一条互斥队列（值为队尾 promise），保证同一 folder 同时只有一次扫描。 */
const locks = new Map()
/** 正在轮询的 folder：root -> watcher 状态。 */
const watchers = new Map()

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function resolveRoot(folder) {
  const raw = String(folder ?? '').trim()
  if (!raw) throw new Error('文件夹路径不能为空')
  const root = path.resolve(raw)
  let stat
  try {
    stat = fs.statSync(root)
  } catch {
    throw new Error(`文件夹不存在或不可读：${root}`)
  }
  if (!stat.isDirectory()) throw new Error(`不是目录：${root}`)
  return root
}

/** 事件里存相对路径（正斜杠）：文件夹整体搬走/改名后，投影不需要跟着重写。 */
function toRelative(root, absolutePath) {
  return path.relative(root, absolutePath).split(path.sep).join('/')
}

/**
 * 走一遍目录，得到"磁盘清单"。
 *
 * 只收普通文件：目录本身不进投影（空目录没有内容可检索），符号链接一律不跟随——
 * 它可能指向根之外、成环，或指向 OneDrive 的占位条目。fs-service 对链接的既有态度
 * 也是"报告但不跟随"，这里保持一致。
 *
 * 读不了的子目录/文件只记进 errors 并跳过：一个权限受限的子目录不该让整次扫描失败，
 * 也不该被误判成"里面的文件都消失了"——所以 errors 非空时调用方不能做删除判定。
 */
function walkFolder(root, limits) {
  const files = new Map()
  const errors = []
  let truncated = false
  let truncatedReason = null

  const visit = (dir, depth) => {
    if (truncated) return

    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      errors.push({ dir, error: error.message })
      return
    }

    // 排序：同一份磁盘状态应该产出同一批事件、同一个 seq 顺序。事件日志的哈希链
    // 是可复算的，顺序不稳定会让"按 seq 排查"变成碰运气。
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))

    for (const entry of entries) {
      if (truncated) return
      const full = path.join(dir, entry.name)

      if (entry.isDirectory()) {
        const lowered = entry.name.toLowerCase()
        // .folder 是知识库自己的元数据目录，摄入它等于自己吃自己。
        if (searchService.SKIP_DIRS.has(lowered) || lowered === eventsLog.FOLDER_DIR) continue
        if (depth + 1 > limits.maxDepth) {
          // 深度被截断同样意味着"没看全"：不能再拿清单去判定删除。
          truncated = true
          truncatedReason = truncatedReason ?? 'depth-cap'
          continue
        }
        visit(full, depth + 1)
        continue
      }

      if (!entry.isFile()) continue

      if (files.size >= limits.maxEntries) {
        truncated = true
        truncatedReason = 'entry-cap'
        return
      }

      let stat
      try {
        stat = fs.statSync(full)
      } catch (error) {
        errors.push({ path: full, error: error.message })
        continue
      }
      files.set(toRelative(root, full), { size: stat.size, mtime: stat.mtimeMs })
    }
  }

  visit(root, 0)
  return { files, errors, truncated, truncatedReason }
}

/**
 * 目录指纹：比 walkFolder 多一步哈希，用于轮询时判断"要不要真的扫一次"。
 *
 * 为什么不用"根目录 mtime"：改一个已存在文件的内容不会动父目录的 mtime，那样轮询
 * 会永远看不见最常见的一种变化。指纹必须覆盖到每个文件的 size + mtime。
 */
function fingerprintFolder(root, limits) {
  const manifest = walkFolder(root, limits)
  const hash = crypto.createHash('sha256')
  const paths = [...manifest.files.keys()].sort()
  for (const relative of paths) {
    const stat = manifest.files.get(relative)
    hash.update(`${relative}\u0000${stat.size}\u0000${stat.mtime}\n`)
  }
  return {
    digest: hash.digest('hex'),
    count: manifest.files.size,
    truncated: manifest.truncated,
    errors: manifest.errors.length,
  }
}

/**
 * 同一 folder 的扫描串行化：后来的请求排在队尾，绝不并发。
 *
 * 为什么必须串行：两次扫描同时读同一个投影、各自算出差异，会各自追加同一批
 * created 事件——日志里就出现重复创建，而投影只能看到一条。排队比"返回 busy 让
 * 调用方重试"更省事，但不适合轮询（会堆积），所以 watch 那边用 ifBusy:'busy' 跳过。
 */
function withFolderLock(root, task) {
  const previous = locks.get(root) ?? Promise.resolve()
  const result = previous.then(() => task())
  // 队尾要吞掉错误：一次失败的扫描不能把后续排队者永远卡在 rejection 上。
  const tail = result.then(
    () => undefined,
    () => undefined,
  )
  locks.set(root, tail)
  void tail.then(() => {
    if (locks.get(root) === tail) locks.delete(root)
  })
  return result
}

function isScanning(folder) {
  const raw = String(folder ?? '').trim()
  if (!raw) return false
  return locks.has(path.resolve(raw))
}

function busyResult(root) {
  return {
    ok: false,
    busy: true,
    folder: root,
    created: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    durationMs: 0,
    scanned: 0,
    truncated: false,
    events: 0,
    headSeq: null,
    error: '同一文件夹已有一个扫描在跑，稍后重试',
  }
}

/**
 * 把一批差异写进事件日志。
 *
 * 为什么不是逐条 folderCore.recordEvent：events-log.append 每写一条都要把整个日志
 * 读一遍（为了算 seq 和 prevHash），逐条追加是 O(n²)——2 万个新文件意味着 2 万次
 * 全量读。这里先用 events-log 导出的哈希原语把整批事件在内存里链接好，再一次性
 * appendFileSync。格式、哈希算法、链规则仍然只有 events-log 一个出处，本函数只
 * 是"批量搬运"，不重新发明格式。
 *
 * 先 verify 再读：往一条已经断裂的链上追加，只会把损坏点推给未来那次 verify，
 * 掩盖真正的断点。两次 O(n) 读换正确顺序，值得。
 */
function appendEventsBatch(root, entries) {
  const report = eventsLog.verify(root)
  if (!report.ok) {
    const failure = new Error(
      `事件日志在 seq ${report.brokenAt} 处断裂（${report.reason}），拒绝写入：${report.detail ?? ''}`,
    )
    failure.brokenAt = report.brokenAt
    failure.reason = report.reason
    throw failure
  }

  const existing = eventsLog.read(root)
  let previous = existing.length ? existing[existing.length - 1] : null

  // 同一批差异共用一个时间戳：它们确实是同一时刻观察到的结果。逐条取 now 只会让
  // 同一批事件看起来先后发生，反而误导审计。
  const at = new Date().toISOString()
  const events = []
  const lines = []

  for (const entry of entries) {
    const event = {
      seq: previous ? Number(previous.seq) + 1 : 1,
      at,
      type: entry.type,
      payload: entry.payload,
      payloadHash: eventsLog.payloadHashOf(entry.payload),
      prevHash: previous ? eventsLog.chainHashOf(previous) : eventsLog.ZERO_HASH,
    }
    lines.push(JSON.stringify(event) + '\n')
    events.push(event)
    previous = event
  }

  fs.mkdirSync(path.dirname(eventsLog.eventsPath(root)), { recursive: true })
  fs.appendFileSync(eventsLog.eventsPath(root), lines.join(''), 'utf8')
  return events
}

/**
 * 一条投影记录与磁盘 stat 是否等价。
 *
 * 两个字段任一不同都要记 file.updated。特别注意不是"mtime 不同才算变"：时间戳
 * 分辨率不足或快速二次写入时 mtime 可能一样，size 才是兜底信号；反过来内容等长
 * 覆盖也能被 mtime 抓到。两个都不一致才算变，是这两个信号的最小共识。
 *
 * 手工 record 的事件可能不带 size/mtime（payload 是自由的），那种记录无法证明
 * "未变化"，保守地记一次 file.updated，让下一次扫描起就有可比字段。
 */
function isUnchanged(entry, diskStat) {
  const previousSize = Number(entry.size)
  const previousMtime = Number(entry.mtime)
  return (
    Number.isFinite(previousSize) &&
    Number.isFinite(previousMtime) &&
    previousSize === diskStat.size &&
    previousMtime === diskStat.mtime
  )
}

/** 墓碑事件里带最后已知的 size/mtime，方便事后判断"消失前是什么状态"。 */
function tombstonePayload(entry) {
  const payload = { path: entry.path }
  const size = Number(entry.size)
  const mtime = Number(entry.mtime)
  if (Number.isFinite(size)) payload.size = size
  if (Number.isFinite(mtime)) payload.mtime = mtime
  return payload
}

function scanOnce(root, limits, startedAt) {
  // 先走磁盘再读投影：listFiles 必要时会 initFolder，把 .folder 建出来；先遍历就
  // 不会把刚建出来的元数据目录当成用户文件（虽然它本来也在黑名单里）。
  const manifest = walkFolder(root, limits)

  // listFiles(includeDeleted) 读的就是 .folder/projection.json；ensureProjection 会
  // 在投影落后于日志头时重建，所以这里拿到的一定是"从已校验事件折出来"的状态。
  const projection = folderCore.listFiles(root, { includeDeleted: true })
  const known = new Map(projection.map((entry) => [entry.path, entry]))

  const created = []
  const updated = []
  const deleted = []
  let unchanged = 0

  for (const [relative, diskStat] of manifest.files) {
    const entry = known.get(relative)
    if (!entry || entry.deleted) {
      // 墓碑再次出现在磁盘上：按"重新创建"记，folder-core 的 fold 会清掉 deleted
      // 标记。身份沿用原 id（路径身份连续），这里不需要发明新身份。
      created.push({ path: relative, size: diskStat.size, mtime: diskStat.mtime })
      continue
    }
    if (isUnchanged(entry, diskStat)) {
      unchanged += 1
      continue
    }
    updated.push({ path: relative, size: diskStat.size, mtime: diskStat.mtime })
  }

  // 删除判定：只有"看全了"才敢做。截断（条目上限/深度上限）时磁盘清单不完整，
  // 把没扫到的当成已删除会制造大批假墓碑，比漏报难收拾得多。
  const deletionSafe = !manifest.truncated && manifest.errors.length === 0
  for (const entry of projection) {
    if (entry.deleted) {
      // 墓碑继续保持删除状态：这不是变化。计入 unchanged，让
      // created+updated+deleted+unchanged 恒等于投影条目数，调用方可自检。
      unchanged += 1
      continue
    }
    if (manifest.files.has(entry.path)) continue
    if (!deletionSafe) continue
    deleted.push(tombstonePayload(entry))
  }

  const events = []
  for (const payload of created) events.push({ type: 'file.created', payload })
  for (const payload of updated) events.push({ type: 'file.updated', payload })
  for (const payload of deleted) events.push({ type: 'file.deleted', payload })

  let appended = []
  let projectionAfter = null
  if (events.length) {
    // 顺序固定：先增、再改、后删。事件日志的顺序就是未来投影重建的顺序，同一批
    // 差异用固定顺序才能保证"同样的磁盘状态 → 同样的日志"。
    appended = appendEventsBatch(root, events)
    // 写投影失败会让投影落后于日志头，但下次 listFiles 会自动重建；日志才是权威。
    projectionAfter = folderCore.rebuildProjection(root)
  }

  const durationMs = Date.now() - startedAt
  return {
    ok: true,
    folder: root,
    created: created.length,
    updated: updated.length,
    deleted: deleted.length,
    unchanged,
    durationMs,
    scanned: manifest.files.size,
    truncated: manifest.truncated,
    ...(manifest.truncatedReason ? { truncatedReason: manifest.truncatedReason } : {}),
    // 读不了的文件/目录数量：非 0 时本次不做删除判定，调用方可以据此提示用户。
    unreadable: manifest.errors.length,
    events: appended.length,
    headSeq: projectionAfter ? projectionAfter.headSeq : null,
    maxEntries: limits.maxEntries,
    maxDepth: limits.maxDepth,
  }
}

/**
 * 扫描一个文件夹，把磁盘差异写进事件日志并重建投影。
 *
 * @param {string} folder 文件夹绝对路径（相对路径会按当前进程 cwd 解析）
 * @param {{ maxEntries?: number, maxDepth?: number, ifBusy?: 'queue' | 'busy' }} [options]
 *   ifBusy='queue'（默认）：同一文件夹已在扫描时排队等它结束，保证串行。
 *   ifBusy='busy'：直接返回 { ok:false, busy:true }，供轮询使用，避免堆积。
 */
async function scanFolder(folder, options = {}) {
  const root = resolveRoot(folder)
  const limits = {
    maxEntries: clampInt(options.maxEntries, 1, DEFAULTS.maxEntries, DEFAULTS.maxEntries),
    maxDepth: clampInt(options.maxDepth, 1, MAX_DEPTH_LIMIT, DEFAULTS.maxDepth),
  }
  const ifBusy = options.ifBusy === 'busy' ? 'busy' : 'queue'
  if (ifBusy === 'busy' && locks.has(root)) return busyResult(root)

  const startedAt = Date.now()
  return withFolderLock(root, () => scanOnce(root, limits, startedAt))
}

/** 轮询的一拍：先比指纹，变了才真扫。 */
async function tick(watcher) {
  if (watcher.stopped) return
  // 上一拍的扫描还没回来：跳过这一拍，不排队。扫描慢于轮询间隔时，队列化只会
  // 让内存里堆一串"早晚要发现同一件事"的任务。
  if (watcher.ticking) {
    watcher.skipped += 1
    return
  }
  watcher.ticking = true
  try {
    watcher.ticks += 1
    watcher.lastCheckAt = new Date().toISOString()

    let probe
    try {
      probe = fingerprintFolder(watcher.root, watcher.limits)
    } catch (error) {
      watcher.lastError = error.message
      return
    }
    const changed = !watcher.baseline || probe.digest !== watcher.baseline.digest
    watcher.baseline = probe
    if (!changed) return

    let result
    try {
      result = await scanFolder(watcher.root, { ...watcher.limits, ifBusy: 'busy' })
    } catch (error) {
      // 扫描失败（例如事件链断裂）不停止轮询：监视本身没问题，下一条变化还要看。
      watcher.lastError = error.message
      return
    }
    if (result.busy) {
      watcher.skipped += 1
      return
    }
    if (!result.ok) return

    watcher.lastScan = result
    // 扫描期间磁盘可能又变了；重新取基线，这一轮不重复报同一件事。
    watcher.baseline = fingerprintFolder(watcher.root, watcher.limits)

    const diff = result.created + result.updated + result.deleted
    if (diff > 0) {
      watcher.changes += 1
      watcher.lastChangeAt = new Date().toISOString()
      if (watcher.onChange) {
        try {
          watcher.onChange({ at: watcher.lastChangeAt, ...result })
        } catch (error) {
          // 回调是外部的：它抛错不能把轮询打死。
          watcher.lastError = `onChange 回调失败：${error.message}`
        }
      }
    }
  } finally {
    watcher.ticking = false
  }
}

function stopWatcher(root) {
  const watcher = watchers.get(root)
  if (!watcher) {
    return { stopped: false, folder: root, watching: false }
  }
  watcher.stopped = true
  clearInterval(watcher.timer)
  watchers.delete(root)
  return {
    stopped: true,
    folder: root,
    watching: false,
    ticks: watcher.ticks,
    changes: watcher.changes,
    skipped: watcher.skipped,
    durationMs: Date.now() - watcher.startedAt,
  }
}

/**
 * 开始轮询监视。返回 stop()。重复调用不会叠加定时器：同一文件夹本来就只需要一个
 * 轮询，两个定时器同时 scan 只会互相排队、白白浪费 IO。
 *
 * @param {string} folder 文件夹绝对路径
 * @param {{ intervalMs?: number, maxEntries?: number, maxDepth?: number,
 *           onChange?: (change: object) => void }} [options]
 * @returns {() => object} stop()
 */
function watchFolder(folder, options = {}) {
  const root = resolveRoot(folder)

  const existing = watchers.get(root)
  if (existing) return existing.stop

  const limits = {
    maxEntries: clampInt(options.maxEntries, 1, DEFAULTS.maxEntries, DEFAULTS.maxEntries),
    maxDepth: clampInt(options.maxDepth, 1, MAX_DEPTH_LIMIT, DEFAULTS.maxDepth),
  }
  const intervalMs = clampInt(
    options.intervalMs,
    MIN_POLL_INTERVAL_MS,
    MAX_POLL_INTERVAL_MS,
    DEFAULTS.pollIntervalMs,
  )

  const watcher = {
    root,
    limits,
    intervalMs,
    onChange: typeof options.onChange === 'function' ? options.onChange : null,
    // 启动时只取基线，不立刻 scan：监视的含义是"从现在开始的变化"。自动扫描会把
    // 启动前的存量悄悄写进事件日志，而用户并没有要求过这件事。
    baseline: null,
    ticking: false,
    stopped: false,
    startedAt: Date.now(),
    ticks: 0,
    changes: 0,
    skipped: 0,
    lastCheckAt: null,
    lastChangeAt: null,
    lastScan: null,
    lastError: null,
    timer: null,
    stop: null,
  }

  try {
    watcher.baseline = fingerprintFolder(root, limits)
  } catch {
    // 首次取基线失败不阻止监视启动：下一拍会再试。
    watcher.baseline = null
  }

  watcher.timer = setInterval(() => {
    void tick(watcher)
  }, intervalMs)
  // unref：轮询不该替用户把进程钉住。Electron 主进程本来就有窗口撑着；纯 Node
  // 场景里，忘记 stop() 的脚本也不该变成退不掉的僵尸。
  if (typeof watcher.timer.unref === 'function') watcher.timer.unref()

  watcher.stop = () => stopWatcher(root)
  watchers.set(root, watcher)
  return watcher.stop
}

/** 开关监视（MCP / IPC 用）。关闭时不再 stat：文件夹可能已经被删/拔掉。 */
function setWatching(folder, enabled, options = {}) {
  const raw = String(folder ?? '').trim()
  if (!raw) throw new Error('文件夹路径不能为空')
  if (enabled) {
    const root = resolveRoot(raw)
    // 不把 stop 函数放进返回值：它会经 IPC 的 structured clone 传出去，函数不可
    // 序列化。需要停表时调用 setWatching(folder, false) 即可。
    watchFolder(root, options)
    const status = watchStatus(root)
    return { ok: true, folder: root, watching: true, intervalMs: status.intervalMs }
  }
  const root = path.resolve(raw)
  const stopped = stopWatcher(root)
  return { ok: true, folder: root, watching: false, stopped: stopped.stopped }
}

/** 监视状态（给 UI / MCP 看"现在到底有没有在盯"）。 */
function watchStatus(folder) {
  const raw = String(folder ?? '').trim()
  const root = raw ? path.resolve(raw) : ''
  const watcher = root ? watchers.get(root) : null
  if (!watcher) return { folder: root, watching: false }
  return {
    folder: root,
    watching: true,
    intervalMs: watcher.intervalMs,
    startedAt: new Date(watcher.startedAt).toISOString(),
    ticks: watcher.ticks,
    changes: watcher.changes,
    skipped: watcher.skipped,
    lastCheckAt: watcher.lastCheckAt,
    lastChangeAt: watcher.lastChangeAt,
    lastScan: watcher.lastScan,
    ...(watcher.lastError ? { lastError: watcher.lastError } : {}),
  }
}

/** 退出时统一停表（Electron before-quit 调用），避免定时器拖住进程。 */
function stopAllWatches() {
  const stopped = []
  for (const root of [...watchers.keys()]) stopped.push(stopWatcher(root))
  return stopped
}

module.exports = {
  scanFolder,
  watchFolder,
  setWatching,
  watchStatus,
  stopAllWatches,
  isScanning,
  fingerprintFolder,
  DEFAULTS,
}
