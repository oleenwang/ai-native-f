// 全局搜索的数据源：开始菜单应用 + 已索引的文件。
//
// 为什么不自己扫盘：Windows 上"全局文件搜索"要么靠 Everything 之类的索引服务，
// 要么慢得没法用。我们走已有的路线：
//   - 应用：扫描开始菜单的快捷方式（.lnk），几十毫秒
//   - 文件：查**已经建好的**倒排索引（weave_index_build 建的 .folder/index.json）
// 这样"全局搜索"是"查已有索引"而不是"扫全盘"，快且不打扰。
//
// 纯 Node、可单测。

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

/** 开始菜单快捷方式所在的位置。 */
function shortcutDirs() {
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData'
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return [
    path.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    // 用户装的程序（不需要管理员权限就能看到的那部分）
    path.join(localAppData, 'Programs'),
  ]
}

/** 从 .lnk 文件名里取出应用名（去掉 .lnk 后缀）。 */
function appNameFromShortcut(file) {
  const base = path.basename(file, path.extname(file))
  // 快捷方式名字里常带" - 快捷方式"/"- Shortcut"，去掉更好看
  return base.replace(/\s*[-–]\s*(快捷方式|Shortcut)$/i, '').trim() || base
}

/**
 * 扫描开始菜单里的应用。
 *
 * **不按 query 过滤** —— 过滤交给渲染层（那里有拼音内核，能用拼音首字母匹配）。
 * 这里过滤的话，用户输 `vs` 就找不到 VSCode，因为服务层只认字面子串。
 *
 * @param {{ limit?: number }} [options]
 * @returns {Array<{ name: string, command: string }>}
 */
function listApps(options = {}) {
  const limit = options.limit ?? 200
  const found = new Map()

  for (const dir of shortcutDirs()) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue // 没装 / 无权限
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (ext !== '.lnk' && ext !== '.url') continue
      const name = appNameFromShortcut(entry.name)
      if (!name) continue
      const command = path.join(dir, entry.name)
      if (!found.has(command)) found.set(command, { name, command })
      if (found.size >= limit) break
    }
    if (found.size >= limit) break
  }

  return [...found.values()].slice(0, limit)
}

/**
 * 从一个文件夹的倒排索引里查文件。
 *
 * 只查**已经建好索引**的目录 —— 全局搜索不该偷偷给人建索引。
 * 没建索引的目录返回空数组（调用方据此提示）。
 *
 * @param {string} folder
 * @param {string} query
 * @param {{ limit?: number }} [options]
 */
function searchIndexedFiles(folder, query, options = {}) {
  const limit = options.limit ?? 50
  const text = String(query ?? '').trim()
  if (!text) return []

  // 延迟 require：index-service 依赖 events-log，两者都是纯 Node，但保持
  // 模块图干净 —— 只有真的要用索引时才加载。
  let indexService
  try {
    indexService = require('./index-service.cjs')
  } catch {
    return []
  }

  try {
    const hits = indexService.searchIndex(folder, text, { limit })
    return hits.map((hit) => ({
      path: String(hit.path ?? hit.url ?? ''),
      name: path.basename(String(hit.path ?? hit.url ?? '')),
      directory: path.dirname(String(hit.path ?? hit.url ?? '')),
    }))
  } catch {
    return []
  }
}

/**
 * 全局搜索：应用 + 索引文件。
 *
 * @param {{ query: string, folders?: string[], appLimit?: number, fileLimit?: number }} request
 */
function globalSearch(request = {}) {
  const query = String(request.query ?? '').trim()
  const folders = Array.isArray(request.folders) ? request.folders : []
  const apps = listApps({ limit: request.appLimit ?? 200 })
  const files = []
  for (const folder of folders) {
    files.push(...searchIndexedFiles(folder, query, { limit: request.fileLimit ?? 30 }))
  }
  return { query, apps, files }
}

/**
 * 启动一个应用。
 *
 * **只允许开始菜单里的快捷方式** —— 不能接受任意命令行。
 * 这是"AI 能调用"的功能，任意命令执行等于把整台机器交出去。
 * 校验方式：解析出的路径必须在开始菜单目录里。
 */
function launchApp(command) {
  const target = path.resolve(String(command ?? ''))
  const allowed = shortcutDirs().map((dir) => path.resolve(dir))
  if (!allowed.some((dir) => target.startsWith(dir + path.sep))) {
    return { ok: false, error: '只能启动开始菜单里的快捷方式' }
  }
  if (!fs.existsSync(target)) return { ok: false, error: 找不到  }
  try {
    // shell.openPath 会用系统默认程序打开；.lnk 需要用 explorer 启动。
    require('node:child_process').spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

module.exports = { listApps, searchIndexedFiles, globalSearch, launchApp, shortcutDirs, appNameFromShortcut }
