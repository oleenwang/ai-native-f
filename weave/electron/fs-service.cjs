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

async function listDirectory(target) {
  const safe = resolveSafe(target)
  if (!safe.ok) return { ok: false, error: safe.reason, path: safe.path }

  try {
    const entries = await fsp.readdir(safe.path, { withFileTypes: true })
    const rows = []
    for (const entry of entries) {
      const full = path.join(safe.path, entry.name)
      let size
      let modified
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      try {
        const stat = await fsp.lstat(full)
        // A symlinked directory is shown as a link, not entered implicitly.
        if (stat.isSymbolicLink()) {
          isDirectory = false
          isFile = false
        }
        size = stat.size
        modified = stat.mtimeMs
      } catch {
        /* unreadable entry: keep it, without metadata */
      }
      rows.push({
        name: entry.name,
        path: full,
        type: isDirectory ? 'directory' : isFile ? 'file' : 'other',
        ...(size === undefined ? {} : { size }),
        ...(modified === undefined ? {} : { modified }),
      })
    }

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

module.exports = {
  defaultRoots,
  setRoots,
  rootsSnapshot,
  listDirectory,
  statEntry,
  readText,
  resolveSafe,
}
