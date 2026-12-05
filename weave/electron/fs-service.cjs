// Filesystem service for the Electron main process.
//
// All privileged file access lives here, behind three rules:
//   1. Every path is resolved and checked against the allowed roots.
//   2. Only plain files and directories are listed; symlinks are reported but
//      never followed outside a root.
//   3. Errors come back as values, not exceptions — a listing failure should
//      render an empty pane with a reason, not crash the renderer.

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

/** Roots the UI is allowed to browse. Seeded with the drives and home. */
function defaultRoots() {
  const roots = []
  const home = require('node:os').homedir()
  if (home) roots.push(home)
  for (const drive of ['C:', 'D:', 'E:', 'F:']) {
    try {
      if (fs.existsSync(drive + path.sep)) roots.push(drive + path.sep)
    } catch {
      /* drive absent */
    }
  }
  return roots
}

let allowedRoots = defaultRoots()

function setRoots(roots) {
  if (Array.isArray(roots) && roots.length) {
    allowedRoots = roots.map((r) => path.resolve(r))
  }
}

function rootsSnapshot() {
  return [...allowedRoots]
}

/** Resolve a path and confirm it sits inside an allowed root. */
function resolveSafe(target) {
  const resolved = path.resolve(String(target ?? ''))
  const normalised = process.platform === 'win32' ? resolved.toLowerCase() : resolved

  for (const root of allowedRoots) {
    const rootNorm = process.platform === 'win32' ? root.toLowerCase() : root
    if (normalised === rootNorm) return { ok: true, path: resolved }
    const prefix = rootNorm.endsWith(path.sep) ? rootNorm : rootNorm + path.sep
    if (normalised.startsWith(prefix)) return { ok: true, path: resolved }
  }
  return { ok: false, path: resolved, reason: '路径不在允许浏览的根目录内' }
}

/** Extract the target from an Internet Shortcut (.url) or .webloc payload. */
function parseShortcutUrl(text) {
  const urlMatch = /^\s*URL\s*=\s*(.+)$/im.exec(text)
  if (urlMatch) return urlMatch[1].trim()
  const locMatch = /<key>\s*URL\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(text)
  if (locMatch) return locMatch[1].trim()
  return undefined
}

function isShortcutName(name) {
  return /\.(url|webloc)$/i.test(name)
}

/**
 * Stat many paths with bounded concurrency.
 *
 * A sequential `await lstat` per entry makes a 10k-entry directory take tens of
 * seconds; unbounded `Promise.all` would exhaust descriptors. Batches keep it
 * fast without thrashing.
 */
async function statMany(paths, concurrency = 64) {
  const results = new Array(paths.length)
  let cursor = 0

  async function worker() {
    while (cursor < paths.length) {
      const index = cursor++
      try {
        results[index] = await fsp.lstat(paths[index])
      } catch {
        results[index] = null
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, paths.length) }, worker)
  await Promise.all(workers)
  return results
}

async function listDirectory(target) {
  const safe = resolveSafe(target)
  if (!safe.ok) return { ok: false, error: safe.reason, path: safe.path }

  try {
    const dirEntries = await fsp.readdir(safe.path, { withFileTypes: true })
    const paths = dirEntries.map((entry) => path.join(safe.path, entry.name))
    const stats = await statMany(paths)

    const rows = dirEntries.map((entry, index) => {
      const stat = stats[index]
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      // A symlinked directory is shown as a link, not entered implicitly.
      if (stat && stat.isSymbolicLink()) {
        isDirectory = false
        isFile = false
      }
      return {
        name: entry.name,
        path: paths[index],
        type: isDirectory ? 'directory' : isFile ? 'file' : 'other',
        ...(stat ? { size: stat.size, modified: stat.mtimeMs } : {}),
      }
    })

    // Enrich internet shortcuts so the UI can open them in place and badge
    // them without a second round-trip.
    await Promise.all(
      rows.map(async (row) => {
        if (row.type !== 'file' || !isShortcutName(row.name)) return
        if ((row.size ?? 0) > 4096) return
        try {
          const text = await fsp.readFile(row.path, 'utf8')
          const url = parseShortcutUrl(text)
          if (url) row.url = url
        } catch {
          /* unreadable shortcut: leave it as a plain file */
        }
      }),
    )

    rows.sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1
      if (b.type === 'directory' && a.type !== 'directory') return 1
      return a.name.localeCompare(b.name)
    })

    return { ok: true, path: safe.path, entries: rows }
  } catch (error) {
    return { ok: false, error: error.message, path: safe.path }
  }
}

async function statEntry(target) {
  const safe = resolveSafe(target)
  if (!safe.ok) return { ok: false, error: safe.reason }

  try {
    const stat = await fsp.lstat(safe.path)
    return {
      ok: true,
      entry: {
        path: safe.path,
        name: path.basename(safe.path),
        type: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other',
        size: stat.size,
        modified: stat.mtimeMs,
      },
    }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** Read a bounded slice of a text file for the preview pane. */
async function readText(target, limit = 200_000) {
  const safe = resolveSafe(target)
  if (!safe.ok) return { ok: false, error: safe.reason }

  try {
    const stat = await fsp.lstat(safe.path)
    if (!stat.isFile()) return { ok: false, error: '不是普通文件' }
    if (stat.size > 16 * 1024 * 1024) return { ok: false, error: '文件过大，暂不预览' }

    const handle = await fsp.open(safe.path, 'r')
    try {
      const length = Math.min(stat.size, limit)
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, 0)
      const text = buffer.toString('utf8')
      return { ok: true, path: safe.path, text, size: stat.size, truncated: stat.size > length }
    } finally {
      await handle.close()
    }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** Read a file as base64 so the renderer can show images without file:// access. */
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
}

async function readBinary(target, maxBytes = 12 * 1024 * 1024) {
  const safe = resolveSafe(target)
  if (!safe.ok) return { ok: false, error: safe.reason }

  try {
    const stat = await fsp.lstat(safe.path)
    if (!stat.isFile()) return { ok: false, error: '不是普通文件' }
    if (stat.size > maxBytes) return { ok: false, error: '文件过大，暂不预览' }

    const data = await fsp.readFile(safe.path)
    const ext = path.extname(safe.path).toLowerCase()
    return {
      ok: true,
      path: safe.path,
      size: stat.size,
      base64: data.toString('base64'),
      mime: IMAGE_MIME[ext] ?? 'application/octet-stream',
    }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/* ---------------------------------------------------------------------------
 * Capture output
 *
 * Saved pages and extracted data go to a fixed, discoverable folder rather than
 * wherever the user happens to be browsing: `<Documents>/Weave/data/<host>/`.
 * Keeping it predictable is what makes the "page became a file" idea usable.
 * ------------------------------------------------------------------------- */

function outputRoot() {
  const { app } = require('electron')
  return path.join(app.getPath('documents'), 'Weave', 'data')
}

/** Turn a URL into a safe folder name. */
function hostFolder(url) {
  try {
    const host = new URL(url).hostname || 'unknown'
    return host.replace(/[^a-z0-9.-]/gi, '_')
  } catch {
    return 'unknown'
  }
}

function slugify(name, fallback = 'capture') {
  const text = String(name ?? '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80)
  return text || fallback
}

/**
 * Write a capture under the output root.
 *
 * @param {{ url?: string, name?: string, format?: string, content: string }} request
 */
async function saveCapture(request) {
  const format = String(request?.format ?? 'txt').replace(/^\./, '')
  const content = String(request?.content ?? '')
  if (!content) return { ok: false, error: '内容为空，没有可保存的东西' }

  const folder = path.join(outputRoot(), hostFolder(request?.url))
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const base = slugify(request?.name ?? 'capture')
  const filename = `${base}-${stamp}.${format}`
  const target = path.join(folder, filename)

  try {
    await fsp.mkdir(folder, { recursive: true })
    await fsp.writeFile(target, content, 'utf8')
    return { ok: true, path: target, bytes: Buffer.byteLength(content, 'utf8') }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

module.exports = {
  defaultRoots,
  setRoots,
  rootsSnapshot,
  listDirectory,
  statEntry,
  readText,
  readBinary,
  resolveSafe,
  createFolder,
  renameEntry,
  moveEntries,
  copyEntries,
  trashEntries,
  undoLast,
  undoDepth,
  saveCapture,
  outputRoot,
}

/* ---------------------------------------------------------------------------
 * Write operations
 *
 * Every mutation records how to reverse itself, so one Ctrl+Z undoes the last
 * action. Trash cannot be reversed in-process (the Recycle Bin owns it), so it
 * reports a recoverable message instead of pretending to be undoable.
 * ------------------------------------------------------------------------- */

const undos = []

function pushUndo(label, undo) {
  undos.push({ label, undo })
  if (undos.length > 50) undos.shift()
}

function undoDepth() {
  return undos.length
}

/** Create a folder inside `dir`. */
async function createFolder(dir, name) {
  const safeDir = resolveSafe(dir)
  if (!safeDir.ok) return { ok: false, error: safeDir.reason }

  const trimmed = String(name ?? '').trim()
  if (!trimmed) return { ok: false, error: '名称不能为空' }
  if (/[\\/:*?"<>|]/.test(trimmed)) return { ok: false, error: '名称包含非法字符' }

  const target = path.join(safeDir.path, trimmed)
  const safeTarget = resolveSafe(target)
  if (!safeTarget.ok) return { ok: false, error: safeTarget.reason }

  try {
    if (fs.existsSync(target)) return { ok: false, error: '同名文件或文件夹已存在' }
    await fsp.mkdir(target)
    pushUndo(`新建文件夹 ${trimmed}`, async () => {
      await fsp.rmdir(target).catch(() => {})
    })
    return { ok: true, path: target }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** Rename one entry in place. */
async function renameEntry(target, newName) {
  const safe = resolveSafe(target)
  if (!safe.ok) return { ok: false, error: safe.reason }

  const trimmed = String(newName ?? '').trim()
  if (!trimmed) return { ok: false, error: '名称不能为空' }
  if (/[\\/:*?"<>|]/.test(trimmed)) return { ok: false, error: '名称包含非法字符' }

  const dest = path.join(path.dirname(safe.path), trimmed)
  const safeDest = resolveSafe(dest)
  if (!safeDest.ok) return { ok: false, error: safeDest.reason }
  if (fs.existsSync(dest)) return { ok: false, error: '同名文件或文件夹已存在' }

  try {
    await fsp.rename(safe.path, dest)
    const original = path.basename(safe.path)
    pushUndo(`重命名 ${original}`, async () => {
      await fsp.rename(dest, safe.path)
    })
    return { ok: true, from: safe.path, to: dest }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** Move entries into a destination directory. */
async function moveEntries(paths, destDir) {
  const safeDest = resolveSafe(destDir)
  if (!safeDest.ok) return { ok: false, error: safeDest.reason }

  const moved = []
  try {
    for (const source of paths ?? []) {
      const safeSource = resolveSafe(source)
      if (!safeSource.ok) return { ok: false, error: safeSource.reason, moved }

      const target = path.join(safeDest.path, path.basename(safeSource.path))
      if (fs.existsSync(target)) return { ok: false, error: `目标已存在：${path.basename(target)}`, moved }

      await fsp.rename(safeSource.path, target)
      moved.push({ from: safeSource.path, to: target })
    }

    if (moved.length) {
      pushUndo(`移动 ${moved.length} 项`, async () => {
        for (const item of [...moved].reverse()) {
          await fsp.rename(item.to, item.from).catch(() => {})
        }
      })
    }
    return { ok: true, moved }
  } catch (error) {
    return { ok: false, error: error.message, moved }
  }
}

/** Copy entries into a destination directory. */
async function copyEntries(paths, destDir) {
  const safeDest = resolveSafe(destDir)
  if (!safeDest.ok) return { ok: false, error: safeDest.reason }

  const copied = []
  try {
    for (const source of paths ?? []) {
      const safeSource = resolveSafe(source)
      if (!safeSource.ok) return { ok: false, error: safeSource.reason, copied }
      const target = path.join(safeDest.path, path.basename(safeSource.path))
      if (fs.existsSync(target)) return { ok: false, error: `目标已存在：${path.basename(target)}`, copied }
      await fsp.cp(safeSource.path, target, { recursive: true, errorOnExist: true })
      copied.push({ from: safeSource.path, to: target })
    }

    if (copied.length) {
      pushUndo(`复制 ${copied.length} 项`, async () => {
        for (const item of [...copied].reverse()) {
          await fsp.rm(item.to, { recursive: true, force: true }).catch(() => {})
        }
      })
    }
    return { ok: true, copied }
  } catch (error) {
    return { ok: false, error: error.message, copied }
  }
}

/**
 * Move entries to the OS Recycle Bin.
 *
 * Deliberately NOT on the undo stack: the Recycle Bin owns the file, and
 * restoring it needs a platform API Electron does not expose. The message says
 * where it went rather than implying an in-app undo.
 */
async function trashEntries(paths) {
  const { shell } = require('electron')
  const trashed = []
  try {
    for (const source of paths ?? []) {
      const safe = resolveSafe(source)
      if (!safe.ok) return { ok: false, error: safe.reason, trashed }
      await shell.trashItem(safe.path)
      trashed.push(safe.path)
    }
    return {
      ok: true,
      trashed,
      message: `已移到回收站（${trashed.length} 项），可从回收站还原`,
    }
  } catch (error) {
    return { ok: false, error: error.message, trashed }
  }
}

/** Undo the most recent reversible operation. */
async function undoLast() {
  const entry = undos.pop()
  if (!entry) return { ok: false, error: '没有可撤销的操作' }
  try {
    await entry.undo()
    return { ok: true, label: entry.label }
  } catch (error) {
    return { ok: false, error: error.message, label: entry.label }
  }
}
