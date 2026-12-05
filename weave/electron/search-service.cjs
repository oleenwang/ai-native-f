// Recursive file search.
//
// Streams hits instead of returning an array: on a large tree the first matches
// should appear immediately, and the user must be able to cancel. A search that
// blocks until it has walked everything is what makes file managers feel dead.
//
// Deliberate limits: a result cap, a depth cap, and a skip list for the
// directories that would otherwise dominate (node_modules, .git, caches).

const fs = require('node:fs')
const path = require('node:path')

/** Directories never worth walking during an interactive search. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '$recycle.bin',
  'system volume information',
  'windows',
  'winsxs',
  'appdata',
])

const DEFAULTS = {
  maxResults: 500,
  maxDepth: 12,
  maxVisited: 200_000,
}

/** Running searches, keyed by a caller-provided id. */
const running = new Map()

/**
 * Start a search.
 *
 * @param {{
 *   id: string,
 *   root: string,
 *   query: string,
 *   maxResults?: number,
 *   maxDepth?: number,
 *   onHit: (entry: object) => void,
 *   onDone: (summary: object) => void,
 * }} options
 */
function start(options) {
  const id = String(options.id)
  const root = String(options.root ?? '')
  const rawQuery = String(options.query ?? '').trim()
  if (!rawQuery) {
    options.onDone?.({ id, total: 0, cancelled: false, reason: 'empty-query' })
    return { ok: false, error: '搜索词为空' }
  }

  const needle = rawQuery.toLowerCase()
  const maxResults = Number(options.maxResults ?? DEFAULTS.maxResults)
  const maxDepth = Number(options.maxDepth ?? DEFAULTS.maxDepth)

  let cancelled = false
  let total = 0
  let visited = 0
  let hitCap = false

  running.set(id, {
    cancel: () => {
      cancelled = true
    },
  })

  const finish = (reason) => {
    running.delete(id)
    options.onDone?.({ id, total, cancelled, reason, visited })
  }

  const walk = (dir, depth) => {
    if (cancelled || hitCap) return
    if (depth > maxDepth) return
    if (visited > DEFAULTS.maxVisited) {
      finish('visited-cap')
      return
    }

    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return // unreadable directory: skip, do not fail the whole search
    }

    for (const entry of entries) {
      if (cancelled || hitCap) return
      visited += 1

      const full = path.join(dir, entry.name)
      const isDirectory = entry.isDirectory()

      if (entry.name.toLowerCase().includes(needle)) {
        total += 1
        options.onHit?.({
          name: entry.name,
          path: full,
          type: isDirectory ? 'directory' : 'file',
          parent: dir,
        })
        if (total >= maxResults) {
          hitCap = true
          finish('result-cap')
          return
        }
      }

      if (isDirectory) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
        walk(full, depth + 1)
      }
    }
  }

  // Search asynchronously so the IPC handler returns immediately and hits can
  // stream while the walk continues.
  setImmediate(() => {
    try {
      const stat = fs.statSync(root)
      if (!stat.isDirectory()) {
        finish('not-a-directory')
        return
      }
    } catch {
      finish('root-missing')
      return
    }
    walk(root, 0)
    if (!hitCap && !cancelled) finish('complete')
  })

  return { ok: true, id }
}

/** Stop a running search. Returns whether one was running. */
function cancel(id) {
  const entry = running.get(String(id))
  if (!entry) return false
  entry.cancel()
  running.delete(String(id))
  return true
}

function activeCount() {
  return running.size
}

module.exports = { start, cancel, activeCount, SKIP_DIRS, DEFAULTS }
