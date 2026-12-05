// Recursive file search.
//
// Streams hits instead of returning an array: on a large tree the first matches
// should appear immediately, and the user must be able to cancel. A search that
// blocks until it has walked everything is what makes file managers feel dead.
//
// Deliberate limits: a result cap, a depth cap, and a skip list for the
// directories that would otherwise dominate (node_modules, .git, caches).
//
// Modes: `name` (default, the historical behaviour), `content` (grep-ish over
// text files, capped per file) and `all` (both; a name hit wins for a file so a
// result is never reported twice). Name matching is substring OR pinyin —
// full, initials and mixed — via search-pinyin.cjs, which also reports the
// highlight ranges. Hits carry `where`, and content hits carry `line` + `snippet`.

const fs = require('node:fs')
const path = require('node:path')
const pinyin = require('./search-pinyin.cjs')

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
  // Reading a file to search it is the expensive branch of this walk, so it is
  // capped hard: only the first megabyte of a file is searched, so a 2 GB log
  // cannot stall the walk. Hits past that boundary are not reported.
  maxContentBytes: 1_000_000,
}

const MODES = new Set(['name', 'content', 'all'])

/** Bytes inspected for NUL before treating a file as binary. */
const BINARY_SNIFF = 8192

/** Context kept on each side of a content match. */
const SNIPPET_BEFORE = 32
const SNIPPET_AFTER = 96

const REPLACEMENT = '\uFFFD'

/** Running searches, keyed by a caller-provided id. */
const running = new Map()

/**
 * A NUL byte near the start is the cheapest reliable binary signal — but a BOM
 * names the encoding first: UTF-16 text is full of NULs and is still text.
 */
function looksBinary(buffer) {
  if (buffer.length >= 2) {
    if ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff)) return false
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return false
  const limit = Math.min(buffer.length, BINARY_SNIFF)
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true
  }
  return false
}

function countReplacements(text) {
  let count = 0
  let at = text.indexOf(REPLACEMENT)
  while (at >= 0) {
    count += 1
    at = text.indexOf(REPLACEMENT, at + 1)
  }
  return count
}

/**
 * Decode a text buffer. BOM first, UTF-8 by default, and GB18030 as a fallback:
 * on a Chinese Windows the files a user wants to search are often GBK, which
 * decodes to replacement characters as UTF-8.
 */
function decodeText(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8')
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le')
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    try {
      return new TextDecoder('utf-16be').decode(buffer.subarray(2))
    } catch {
      return buffer.subarray(2).toString('utf8')
    }
  }

  const utf8 = buffer.toString('utf8')
  if (!utf8.includes(REPLACEMENT)) return utf8
  try {
    const gb = new TextDecoder('gb18030').decode(buffer)
    if (countReplacements(gb) < countReplacements(utf8)) return gb
  } catch {
    /* codec unavailable in this build: keep the UTF-8 reading */
  }
  return utf8
}

/** 1-based line number of an offset. */
function lineNumberAt(text, at) {
  let line = 1
  let index = -1
  while ((index = text.indexOf('\n', index + 1)) >= 0 && index < at) line += 1
  return line
}

/**
 * Describe a content hit: one line, trimmed around the match, plus the match
 * range inside that snippet (so the renderer can highlight it).
 */
function describeHit(text, at, length) {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1
  let lineEnd = text.indexOf('\n', at + length)
  if (lineEnd < 0) lineEnd = text.length
  const lineText = text.slice(lineStart, lineEnd).replace(/\r$/, '')

  const hitInLine = at - lineStart
  const from = Math.max(0, hitInLine - SNIPPET_BEFORE)
  const to = Math.min(lineText.length, hitInLine + length + SNIPPET_AFTER)

  let snippet = lineText.slice(from, to)
  let offset = hitInLine - from
  if (from > 0) {
    snippet = '…' + snippet
    offset += 1
  }
  if (to < lineText.length) snippet += '…'

  return {
    line: lineNumberAt(text, at),
    snippet: snippet.trimEnd(),
    ranges: [[offset, offset + length]],
  }
}

/** Read at most maxBytes of a file and look for the literal needle. */
function searchContent(fullPath, needle, maxBytes) {
  let stat
  try {
    stat = fs.statSync(fullPath)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size === 0) return null

  let buffer
  try {
    const size = Math.min(stat.size, maxBytes)
    const fd = fs.openSync(fullPath, 'r')
    try {
      const chunk = Buffer.allocUnsafe(size)
      const read = fs.readSync(fd, chunk, 0, size, 0)
      buffer = read < size ? chunk.subarray(0, read) : chunk
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null // unreadable file: skip, do not fail the whole search
  }

  if (looksBinary(buffer)) return null
  const text = decodeText(buffer)
  const at = text.toLowerCase().indexOf(needle)
  if (at < 0) return null
  return describeHit(text, at, needle.length)
}

/**
 * Start a search.
 *
 * @param {{
 *   id: string,
 *   root: string,
 *   query: string,
 *   mode?: 'name' | 'content' | 'all',
 *   maxResults?: number,
 *   maxDepth?: number,
 *   maxContentBytes?: number,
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
  const mode = MODES.has(options.mode) ? options.mode : 'name'
  const maxResults = Number(options.maxResults ?? DEFAULTS.maxResults)
  const maxDepth = Number(options.maxDepth ?? DEFAULTS.maxDepth)
  const maxContentBytes = Math.max(1, Number(options.maxContentBytes ?? DEFAULTS.maxContentBytes))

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
    options.onDone?.({ id, total, cancelled, reason, visited, mode })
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

      let hit = null
      if (mode !== 'content') {
        const found = pinyin.match(entry.name, rawQuery)
        if (found.matched) hit = { where: 'name', ranges: found.ranges }
      }
      if (!hit && !isDirectory && mode !== 'name') {
        const content = searchContent(full, needle, maxContentBytes)
        if (content) hit = { where: 'content', ...content }
      }

      if (hit) {
        total += 1
        options.onHit?.({
          name: entry.name,
          path: full,
          type: isDirectory ? 'directory' : 'file',
          parent: dir,
          where: hit.where,
          ranges: hit.ranges,
          // Content hits also say where in the file: 1-based line and the
          // snippet the range is relative to.
          ...(hit.where === 'content' ? { line: hit.line, snippet: hit.snippet } : {}),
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
