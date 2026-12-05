// 文件夹能力层入口。
//
// 对外只暴露这一层：initFolder / recordEvent / rebuildProjection / folderState /
// listFiles / searchFiles。它刻意不 require('electron')——能力长在文件夹身上，
// 脱离桌面壳也必须能跑。否则无法单测，也做不到"DSH 拔掉，文件夹照常工作"。
//
// 两份数据，一个方向：events.log 是唯一权威，projection.json 只是从事件 fold
// 出来的缓存，随时可删可重建。所以写顺序永远是"先事件、后投影"；反过来会在崩溃
// 时留下"投影声称有、日志里没有"的假事实，那是最难查的一类损坏。
//
// 删除是 tombstone：事件记 deleted:true，原文和事件都不物理移除。日志要拿来
// 审计和时间旅行，就不能有抹历史的操作；检索侧按 deleted 过滤即可。
//
// 已知缺口（刻意留到下一层）：单写者文件锁、Ed25519 真签名、快照 manifest、
// 增量索引。spine 先立住，投影和签名都挂在上面长。

const fs = require('node:fs')
const path = require('node:path')
const eventsLog = require('./events-log.cjs')

/** 存储 schema 版本。由能力层独占迁移，只做加法；DSH 升级绝不触发重建。 */
const SCHEMA_VERSION = 1

const SCHEMA_FILE = 'schema_version'
const IDENTITY_FILE = 'identity.pub'
const PROJECTION_FILE = 'projection.json'

// 占位而非真公钥：写一段看起来像密钥的东西，比写"这里还没有"更危险——
// 验签会失败，而人不会意识到那是假的。签名快照是下一层的事，这里如实说明。
const IDENTITY_PLACEHOLDER = `# identity.pub —— 占位，不是可用公钥
#
# 设计上这里应是 Ed25519 公钥；私钥放 OS keychain / DPAPI，永不落盘。
# 当前状态：哈希链已能发现篡改（防篡改不需要密钥），但"这份知识确实出自
# 本文件夹"仍无法验证。签名快照 snapshots/<seq>.manifest 是紧接着要补的一层。
`

function resolveRoot(folder) {
  const root = String(folder ?? '').trim()
  if (!root) throw new Error('文件夹路径不能为空')
  return path.resolve(root)
}

function metaDir(root) {
  return path.join(resolveRoot(root), eventsLog.FOLDER_DIR)
}

function metaFile(root, name) {
  return path.join(metaDir(root), name)
}

function readSchemaVersion(root) {
  const file = metaFile(root, SCHEMA_FILE)
  if (!fs.existsSync(file)) return null
  const value = Number(fs.readFileSync(file, 'utf8').trim())
  return Number.isInteger(value) ? value : null
}

function isInitialized(root) {
  return fs.existsSync(metaFile(root, SCHEMA_FILE))
}

/**
 * 建库：创建 .folder/、schema_version、identity.pub，并把空投影落盘。
 *
 * 幂等：已存在的 schema_version 不覆盖。版本迁移是独占操作，不该被一次普通的
 * init 顺手改掉；将来迁移走单独的 upgrade 入口。
 */
function initFolder(folder) {
  const root = resolveRoot(folder)
  fs.mkdirSync(metaDir(root), { recursive: true })

  const schemaFile = metaFile(root, SCHEMA_FILE)
  let created = false
  if (!fs.existsSync(schemaFile)) {
    fs.writeFileSync(schemaFile, String(SCHEMA_VERSION) + '\n', 'utf8')
    created = true
  }

  const identityFile = metaFile(root, IDENTITY_FILE)
  if (!fs.existsSync(identityFile)) fs.writeFileSync(identityFile, IDENTITY_PLACEHOLDER, 'utf8')

  // 空日志文件先建出来，让 .folder/ 的四个成员在 init 之后就是齐的；读者不必
  // 猜"没文件是还没初始化还是被删了"。
  const logFile = eventsLog.eventsPath(root)
  if (!fs.existsSync(logFile)) fs.writeFileSync(logFile, '', 'utf8')

  // 建库即落一份可读投影，避免读者面对"有日志没投影"的中间态。
  const projection = rebuildProjection(root)

  return {
    ok: true,
    folder: root,
    schemaVersion: readSchemaVersion(root),
    created,
    headSeq: projection.headSeq,
    merkleRoot: projection.merkleRoot,
  }
}

/**
 * 记录一条事件。未初始化时先建库——调用方是 MCP 工具和上层功能，多要求一步
 * initFolder 只会制造"忘记初始化"的偶发失败。
 */
function recordEvent(folder, type, payload) {
  const root = resolveRoot(folder)
  if (!isInitialized(root)) initFolder(root)
  return eventsLog.append(root, type, payload)
}

/** 从事件 fold 出投影。纯函数式：同样的日志一定得到同样的投影。 */
function foldEvents(events) {
  const files = new Map()
  const counts = { created: 0, updated: 0, deleted: 0, moved: 0, other: 0, total: events.length, live: 0 }
  let lastEventAt = null

  const entryAt = (filePath, event) => {
    let entry = files.get(filePath)
    if (!entry) {
      // 更新/删除先于创建到达时按"首次出现"处理：宁可多记一条文件，也不要丢
      // 事件。摄入顺序的问题应该在上游修，而不是在这里把日志读漏。
      entry = {
        path: filePath,
        id: event.seq,
        createdAt: event.at,
        updatedAt: event.at,
        deleted: false,
        deletedAt: null,
        moves: 0,
      }
      files.set(filePath, entry)
    }
    return entry
  }

  for (const event of events) {
    const payload = event.payload ?? {}
    lastEventAt = event.at

    switch (event.type) {
      case 'file.created': {
        counts.created += 1
        const entry = entryAt(String(payload.path), event)
        // 复活（tombstone 后又创建）暂不区分新身份，沿用同一个 id，与 move 保
        // 身份同一原则：路径是显示，身份是事件流里的连续性。
        entry.deleted = false
        entry.deletedAt = null
        entry.updatedAt = event.at
        if (payload.size !== undefined) entry.size = payload.size
        if (payload.mtime !== undefined) entry.mtime = payload.mtime
        break
      }
      case 'file.updated': {
        counts.updated += 1
        const entry = entryAt(String(payload.path), event)
        entry.updatedAt = event.at
        if (payload.size !== undefined) entry.size = payload.size
        if (payload.mtime !== undefined) entry.mtime = payload.mtime
        break
      }
      case 'file.deleted': {
        counts.deleted += 1
        const entry = entryAt(String(payload.path), event)
        entry.deleted = true
        entry.deletedAt = event.at
        entry.updatedAt = event.at
        break
      }
      case 'file.moved': {
        counts.moved += 1
        const from = String(payload.from)
        const to = String(payload.to)
        const entry = files.get(from)
        if (entry) {
          // 搬移是身份连续的事件，不是"删了再建"：id / createdAt 原样带过去。
          files.delete(from)
          entry.path = to
          entry.moves += 1
          entry.updatedAt = event.at
          files.set(to, entry)
        } else {
          entryAt(to, event)
        }
        break
      }
      default: {
        // 未知类型不吞掉：计数保留，未来 schema 加事件时旧读者也能诚实报告。
        counts.other += 1
        break
      }
    }
  }

  const list = [...files.values()]
  for (const entry of list) if (!entry.deleted) counts.live += 1
  list.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))

  return { counts, files: list, lastEventAt }
}

/**
 * 从事件重建投影并写盘。
 *
 * 先 verify：拿一条已被篡改的日志重建，等于把篡改"洗"成一份看上去干净的投影。
 * 宁可拒绝重建，也不能产出一份无法自证来源的投影。
 */
function rebuildProjection(folder) {
  const root = resolveRoot(folder)
  const report = eventsLog.verify(root)
  if (!report.ok) {
    const failure = new Error(
      `事件日志在 seq ${report.brokenAt} 处断裂（${report.reason}），拒绝重建投影：${report.detail ?? ''}`,
    )
    failure.brokenAt = report.brokenAt
    failure.reason = report.reason
    throw failure
  }

  const events = eventsLog.read(root)
  const folded = foldEvents(events)

  const projection = {
    schemaVersion: readSchemaVersion(root) ?? SCHEMA_VERSION,
    headSeq: report.headSeq,
    merkleRoot: report.merkleRoot,
    lastEventAt: folded.lastEventAt,
    counts: folded.counts,
    files: folded.files,
  }

  // 先写临时文件再改名：投影是派生物，但半截 JSON 会让读者连"重建一次"都想不到。
  const target = metaFile(root, PROJECTION_FILE)
  const temporary = target + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify(projection, null, 2) + '\n', 'utf8')
  fs.renameSync(temporary, target)

  return projection
}

/**
 * 取投影，必要时自动重建。
 *
 * 投影只是缓存，落后不可怕；可怕的是读者不知道它落后。用 headSeq + schemaVersion
 * 比对日志头，不一致就地重建，比要求每个调用方记得刷新可靠得多。
 */
function ensureProjection(root) {
  const file = metaFile(root, PROJECTION_FILE)
  const head = eventsLog.head(root)
  if (fs.existsSync(file)) {
    try {
      const projection = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (projection.headSeq === head.seq && projection.schemaVersion === readSchemaVersion(root)) {
        return projection
      }
    } catch {
      /* 坏投影直接重建：它本来就可丢 */
    }
  }
  return rebuildProjection(root)
}

/**
 * 文件夹状态。
 *
 * headSeq / merkleRoot / counts 全部现场从日志算，不读投影：状态查询是"现在
 * 到底有什么"的问题，交给一份可能过期的缓存回答就是拿正确性换速度。
 */
function folderState(folder) {
  const root = resolveRoot(folder)
  const events = eventsLog.read(root)
  const report = eventsLog.verify(root)
  if (!report.ok) {
    const failure = new Error(
      `事件日志在 seq ${report.brokenAt} 处断裂（${report.reason}）：${report.detail ?? ''}`,
    )
    failure.brokenAt = report.brokenAt
    failure.reason = report.reason
    throw failure
  }

  const folded = foldEvents(events)
  return {
    schemaVersion: readSchemaVersion(root) ?? SCHEMA_VERSION,
    headSeq: report.headSeq,
    merkleRoot: report.merkleRoot,
    counts: folded.counts,
    lastEventAt: folded.lastEventAt,
  }
}

/**
 * 列出文件（投影视图）。
 *
 * 默认过滤 deleted：这是"删除语义贯穿四层"的检索侧落点——日志保留历史，
 * 面向用户的面板看到的只有活着的文件。
 */
function listFiles(folder, options = {}) {
  const root = resolveRoot(folder)
  if (!isInitialized(root)) initFolder(root)
  const projection = ensureProjection(root)
  const includeDeleted = Boolean(options.includeDeleted)
  return projection.files.filter((entry) => includeDeleted || !entry.deleted)
}

/** 路径子串检索（大小写不敏感），同样默认过滤 tombstone。 */
function searchFiles(folder, query, options = {}) {
  const needle = String(query ?? '').trim().toLowerCase()
  if (!needle) return []
  return listFiles(folder, options).filter((entry) => entry.path.toLowerCase().includes(needle))
}

module.exports = {
  initFolder,
  recordEvent,
  rebuildProjection,
  folderState,
  listFiles,
  searchFiles,
  SCHEMA_VERSION,
}
