// 可逆操作记录（undo log）。
//
// 为什么要单独一份日志：授权放开之后，AI 可以在一个目录里连着做几十次移动/
// 改名，误操作的唯一出路不能只有"回收站"。撤销要跨进程、跨重启都还在，所以
// 它必须落盘，而不是像 fs-service 里那个内存栈一样随窗口关掉就没了。
//
// 存在 `<folder>/.folder/undo.log`，与 events.log 同一个目录，但是**独立文件**：
// 它是"人/助手做过什么"的操作历史，不是文件夹的知识事件。两者混在一起，会让
// 重建投影时冒出一堆与文件内容无关的事件。
//
// 纯 Node：不 require('electron')。这样它能脱离桌面壳单测，也让主进程之外
// （比如将来的命令行工具）能复用同一套撤销语义。
//
// 记录形状：
//   { id, at, kind, reversible, before, after, undone }
//
// kind 与撤销动作：
//   move       ↦ 把 after.to 移回 before.from（两端都记绝对路径）
//   rename     ↦ 把 after.path 改回 before.path（旧名/新名都记）
//   newFolder  ↦ 删掉 after.path（仅当它还是空的）
//   delete     ↦ 不可逆：文件已进系统回收站，记录 reversible:false 并提示去回收站
//
// 撤销是**一次性**的：成功后把该条标记 undone:true，同一 id 再撤会被拒绝。
// 失败（比如原位置被占）**不**标记，用户处理完冲突还能重试——把一次失败当成
// 已撤销，是最坏的行为：日志说撤了，文件其实没回去。

const fs = require('node:fs')
const path = require('node:path')

// 与 folder-core 的 .folder/ 约定一致；这里不 require folder-core，避免为了一
// 个目录名把知识层整条依赖链拖进来。
const META_DIR = '.folder'
const UNDO_FILE = 'undo.log'

/** 最多保留这么多条；超出丢弃最旧的。 */
const MAX_ENTRIES = 200

// 路径校验复用 fs-service 的 allowlist：撤销只能动渲染层本来就能浏览的地方。
// fs-service 顶层不 require electron，所以这里仍然是纯 Node。
const fsService = require('./fs-service.cjs')

function resolveRoot(folder) {
  const text = String(folder ?? '').trim()
  if (!text) throw new Error('文件夹路径不能为空')
  const safe = fsService.resolveSafe(text)
  if (!safe.ok) throw new Error(`${safe.reason}：${text}`)
  return safe.path
}

function undoDir(root) {
  return path.join(root, META_DIR)
}

function undoPath(root) {
  return path.join(undoDir(root), UNDO_FILE)
}

/** 解析一条记录里的绝对路径，并确认它仍在允许浏览的根目录内。 */
function resolveRecordPath(target, label) {
  const text = String(target ?? '').trim()
  if (!text) throw new Error(`${label}为空，无法撤销`)
  const safe = fsService.resolveSafe(text)
  if (!safe.ok) throw new Error(`${safe.reason}：${text}`)
  return safe.path
}

function makeId() {
  return `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function isKnownKind(kind) {
  return kind === 'move' || kind === 'rename' || kind === 'newFolder' || kind === 'delete'
}

/**
 * 读全部记录，文件顺序（旧 → 新）。
 *
 * 一行坏掉只丢那一行：手工编辑或半截写入不该让整份撤销历史消失，否则用户会
 * 在"明明做过操作却没有可撤销项"里困惑。
 */
function readEntries(root) {
  const file = undoPath(root)
  if (!fs.existsSync(file)) return []
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }

  const entries = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') continue
      if (!isKnownKind(parsed.kind)) continue
      entries.push({
        ...parsed,
        reversible: parsed.kind === 'delete' ? false : parsed.reversible !== false,
        undone: parsed.undone === true,
      })
    } catch {
      /* 坏行跳过，保留其余历史 */
    }
  }
  return entries
}

/** 整份重写：先写临时文件再改名，避免半截 JSONL 成为下一轮读取的输入。 */
function writeEntries(root, entries) {
  fs.mkdirSync(undoDir(root), { recursive: true })
  const file = undoPath(root)
  const temporary = `${file}.tmp`
  const body = entries.map((entry) => JSON.stringify(entry)).join('\n')
  fs.writeFileSync(temporary, body ? `${body}\n` : '', 'utf8')
  fs.renameSync(temporary, file)
}

/**
 * 追加一条可撤销记录。
 *
 * @param {string} folder 操作发生的文件夹（日志落在这里的 .folder/undo.log）
 * @param {{ kind: string, before?: object, after?: object, at?: string, reversible?: boolean }} entry
 * @returns {{ ok: boolean, entry?: object, error?: string }}
 */
function record(folder, entry) {
  let root
  try {
    root = resolveRoot(folder)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  if (!entry || typeof entry !== 'object') return { ok: false, error: '记录内容不能为空' }

  const kind = String(entry.kind ?? '')
  if (!isKnownKind(kind)) return { ok: false, error: `未知的操作类型：${kind || '空'}` }

  const record = {
    id: makeId(),
    at: entry.at && !Number.isNaN(Date.parse(entry.at)) ? new Date(entry.at).toISOString() : new Date().toISOString(),
    kind,
    // 删除永远不可逆（回收站由操作系统持有，进程内还原不了）；即使调用方写
    // reversible:true 也不能骗人。
    reversible: kind === 'delete' ? false : entry.reversible !== false,
    before: entry.before && typeof entry.before === 'object' ? entry.before : {},
    after: entry.after && typeof entry.after === 'object' ? entry.after : {},
    undone: false,
  }

  try {
    fs.mkdirSync(undoDir(root), { recursive: true })
    fs.appendFileSync(undoPath(root), `${JSON.stringify(record)}\n`, 'utf8')
    rotate(root)
    return { ok: true, entry: record }
  } catch (error) {
    // 撤销记录写不进去，不能反过来把已经成功的文件操作判成失败。
    return { ok: false, error: error.message, entry: record }
  }
}

/** 超过上限时丢弃最旧的记录。只有这一步会重写整份文件。 */
function rotate(root) {
  const entries = readEntries(root)
  if (entries.length <= MAX_ENTRIES) return
  writeEntries(root, entries.slice(-MAX_ENTRIES))
}

/**
 * 列出最近的操作，新的在前。
 *
 * 包含不可逆与已撤销的条目：面板必须能解释"为什么这条不能撤"，把删除从列表里
 * 藏起来只会让人以为它没发生过。
 *
 * @param {string} folder
 * @param {number} [limit]
 * @returns {object[]}
 */
function list(folder, limit = 100) {
  let root
  try {
    root = resolveRoot(folder)
  } catch {
    return []
  }
  const max = Math.max(1, Math.min(MAX_ENTRIES, Number.isFinite(limit) ? Math.trunc(limit) : 100))
  return readEntries(root).slice(-max).reverse()
}

function undoName(filePath) {
  const name = path.basename(filePath)
  return name || filePath
}

function deleteHint(entry) {
  const paths = Array.isArray(entry.before?.paths) ? entry.before.paths.filter(Boolean) : []
  const count = paths.length || 1
  const sample = paths[0] ? undoName(String(paths[0])) : '文件'
  return `删除不可撤销：${sample}${count > 1 ? ` 等 ${count} 项` : ''}已移到系统回收站，请到回收站还原`
}

/**
 * 执行一条记录的逆操作。成功返回 { ok:true, message }；失败返回 { ok:false, message }。
 * 这里只做文件系统动作；标记 undone 由 undo() 负责。
 */
function performUndo(entry) {
  switch (entry.kind) {
    case 'move': {
      const from = resolveRecordPath(entry.before?.from, '移动前的位置')
      const to = resolveRecordPath(entry.after?.to, '移动后的位置')
      if (!fs.existsSync(to)) return { ok: false, message: `文件已不在 ${to}，可能已被移动或删除` }
      if (fs.existsSync(from)) return { ok: false, message: `原位置 ${from} 已被占用，先处理同名项再撤销` }
      fs.mkdirSync(path.dirname(from), { recursive: true })
      fs.renameSync(to, from)
      return { ok: true, message: `已把「${undoName(to)}」移回 ${from}` }
    }
    case 'rename': {
      const oldPath = resolveRecordPath(entry.before?.path, '改名前的位置')
      const newPath = resolveRecordPath(entry.after?.path, '改名后的位置')
      if (!fs.existsSync(newPath)) return { ok: false, message: `文件已不在 ${newPath}，可能已被移动或删除` }
      if (fs.existsSync(oldPath)) return { ok: false, message: `旧名字 ${undoName(oldPath)} 已被占用，先处理同名项再撤销` }
      fs.renameSync(newPath, oldPath)
      return { ok: true, message: `已把「${undoName(newPath)}」改回「${undoName(oldPath)}」` }
    }
    case 'newFolder': {
      const created = resolveRecordPath(entry.after?.path, '新建的文件夹')
      if (!fs.existsSync(created)) {
        // 已经不在盘上了：等同于目标状态，可以标成已撤销（幂等）。
        return { ok: true, message: `文件夹已不存在，记录标记为已撤销` }
      }
      let stat
      try {
        stat = fs.lstatSync(created)
      } catch (error) {
        return { ok: false, message: error.message }
      }
      if (!stat.isDirectory()) return { ok: false, message: `${created} 已经不是文件夹，不撤销` }
      let children = []
      try {
        children = fs.readdirSync(created)
      } catch (error) {
        return { ok: false, message: error.message }
      }
      if (children.length) {
        // 只删"还是空的"目录：里面后来放进去的东西不是这次操作的一部分。
        return {
          ok: false,
          message: `文件夹里已经有 ${children.length} 项，不能自动删除（避免连带删掉后来放进去的内容）`,
        }
      }
      fs.rmdirSync(created)
      return { ok: true, message: `已删除新建的文件夹「${undoName(created)}」` }
    }
    default:
      return { ok: false, message: `未知的操作类型：${entry.kind}` }
  }
}

/**
 * 撤销一条记录。
 *
 * @param {string} folder 记录所在的文件夹
 * @param {string} id
 * @returns {{ ok: boolean, kind: string | null, message: string }}
 */
function undo(folder, id) {
  let root
  try {
    root = resolveRoot(folder)
  } catch (error) {
    return { ok: false, kind: null, message: error.message }
  }
  const entries = readEntries(root)
  const index = entries.findIndex((item) => item.id === id)
  if (index < 0) {
    return { ok: false, kind: null, message: '没有找到这条操作记录（可能已被轮转丢弃）' }
  }

  const entry = entries[index]
  if (entry.undone) {
    return { ok: false, kind: entry.kind, message: '这条操作已经撤销过了，不会重复执行' }
  }
  if (!entry.reversible) {
    return { ok: false, kind: entry.kind, message: deleteHint(entry) }
  }

  let outcome
  try {
    outcome = performUndo(entry)
  } catch (error) {
    return { ok: false, kind: entry.kind, message: error.message }
  }
  if (!outcome.ok) return { ok: false, kind: entry.kind, message: outcome.message }

  entry.undone = true
  entry.undoneAt = new Date().toISOString()
  try {
    writeEntries(root, entries)
  } catch (error) {
    // 文件已经还原了。这里失败只影响"防重复"标记，如实在结果里说明。
    return {
      ok: true,
      kind: entry.kind,
      message: `${outcome.message}（撤销标记写回失败：${error.message}）`,
    }
  }
  return { ok: true, kind: entry.kind, message: outcome.message }
}

module.exports = { record, list, undo, MAX_ENTRIES }
