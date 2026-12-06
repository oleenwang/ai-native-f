// Non-image preview metadata for the Electron main process.
//
// The preview pane can already show text, Markdown, CSV and images. This service
// covers the three formats that need a *container* reader rather than a text
// reader: PDF, ZIP archives and video files.
//
// Design rules, in the same spirit as thumbnail.cjs:
//
//   1. Metadata only. The renderer never receives bytes or a `file://` URL, so a
//      local path can never become an `src` in the page (the document CSP and
//      the security policy both forbid that, and it would be a real escape
//      hatch). Opening the file happens in the OS, through `shell.openPath`.
//   2. Every path goes through fs-service's allowlist first, exactly like the
//      file panes. A path the user cannot browse cannot be measured either.
//   3. Hand-written container parsing, no third-party code: a PDF page count, a
//      ZIP central directory and an MP4/EBML header are small, well-specified
//      reads. Where the format does not say, the answer is `ok: false` with a
//      reason — never a guessed number.
//   4. Results are cached by (path, mtime, size), so reopening the same preview
//      while scrolling or re-hovering does not re-read the file, and an edited
//      file misses the cache by construction (a stale page count is impossible).
//
// Bounded work: a preview must never stall the main process. Reads are capped
// (PDF metadata scan, ZIP central directory, next-box headers), and a file that
// exceeds a cap is reported as skipped rather than read in full.

const fsp = require('node:fs/promises')
const path = require('node:path')
const zlib = require('node:zlib')
const fsService = require('./fs-service.cjs')

/* ---------------------------------------------------------------------------
 * Limits
 * ------------------------------------------------------------------------- */

/** A PDF larger than this is not scanned at all (metadata only, but still IO). */
const MAX_PDF_BYTES = 32 * 1024 * 1024
/** Video files can be huge; only box headers and `moov` are read. */
const MAX_VIDEO_PROBE_BYTES = 8 * 1024 * 1024
/** Central directory bytes read per archive; enough for thousands of entries. */
const MAX_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024
/** Entries returned to the renderer. The UI shows the first 200. */
const MAX_ARCHIVE_ENTRIES = 2000
/** Bounds on the LRU below. */
const MAX_CACHE_ENTRIES = 256
const MAX_CACHE_BYTES = 8 * 1024 * 1024

const PDF_EXTENSIONS = new Set(['.pdf'])

/** Extensions we can list, because they are ZIP containers. */
const ZIP_EXTENSIONS = new Set([
  '.zip',
  '.jar',
  '.epub',
  '.cbz',
  '.apk',
  '.vsix',
  '.whl',
  '.xpi',
  '.ipa',
])

/**
 * Office documents that are ZIP + XML: the two formats this version reads.
 *
 * They are listed after the archives on purpose — a `.docx` is not offered as a
 * ZIP listing, it is offered as a document, because that is what the person
 * clicking it wants to see. The parsing lives in office-preview.cjs; the ZIP
 * container reader it reuses lives below.
 */
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx'])

/** Office-adjacent formats we deliberately do not read in this version. */
const UNSUPPORTED_OFFICE_EXTENSIONS = new Set([
  '.pptx',
  '.pptm',
  '.ppsx',
  '.ppsm',
  '.docm',
  '.xlsm',
  '.dotx',
  '.xltx',
  '.doc',
  '.xls',
])

/** Archive containers we deliberately do not parse yet. */
const UNSUPPORTED_ARCHIVE_EXTENSIONS = new Set([
  '.7z',
  '.rar',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.tbz',
  '.xz',
  '.txz',
  '.zst',
  '.lzh',
  '.lha',
  '.cab',
  '.iso',
  '.dmg',
])

/** ISO base media files (MP4 family). */
const MP4_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.qt', '.3gp', '.3g2', '.f4v'])

/** Matroska / WebM. */
const EBML_EXTENSIONS = new Set(['.webm', '.mkv', '.mka', '.mks'])

/** Video containers we do not parse yet. */
const UNSUPPORTED_VIDEO_EXTENSIONS = new Set([
  '.avi',
  '.wmv',
  '.flv',
  '.mpg',
  '.mpeg',
  '.m2ts',
  '.mts',
  '.ts',
  '.vob',
  '.ogv',
  '.rm',
  '.rmvb',
  '.asf',
  '.divx',
  '.mxf',
])

const ZIP_SIGNATURE_EOCD = 0x06054b50
const ZIP_SIGNATURE_EOCD64 = 0x06064b50
const ZIP_SIGNATURE_EOCD64_LOCATOR = 0x07064b50
const ZIP_SIGNATURE_CENTRAL = 0x02014b50
const ZIP64_EXTRA_ID = 0x0001
const ZIP_FLAG_UTF8 = 0x0800
const ZIP_FLAG_ENCRYPTED = 0x0001

/* ---------------------------------------------------------------------------
 * Path classification
 *
 * One place decides what a path is, so the three entry points and the renderer
 * agree. `supported: false` still carries the kind and format: an unsupported
 * container is a fact worth showing ("7z needs a plugin"), not an unknown.
 * ------------------------------------------------------------------------- */

/**
 * @param {string} target
 * @returns {{ kind: 'pdf' | 'archive' | 'video' | 'office' | 'unsupported', format: string | null, supported: boolean, error?: string }}
 */
function classifyPreview(target) {
  const extension = path.extname(String(target ?? '')).toLowerCase()

  if (PDF_EXTENSIONS.has(extension)) return { kind: 'pdf', format: 'pdf', supported: true }

  if (OFFICE_EXTENSIONS.has(extension)) return { kind: 'office', format: extension.slice(1), supported: true }

  if (UNSUPPORTED_OFFICE_EXTENSIONS.has(extension)) {
    return {
      kind: 'office',
      format: extension.slice(1),
      supported: false,
      error: `${extension} 暂不支持预览：本版内置只读 .docx / .xlsx（演示文稿与旧版二进制格式留到后续）`,
    }
  }

  if (ZIP_EXTENSIONS.has(extension)) return { kind: 'archive', format: 'zip', supported: true }

  if (UNSUPPORTED_ARCHIVE_EXTENSIONS.has(extension)) {
    return {
      kind: 'archive',
      format: extension.slice(1),
      supported: false,
      error: `${extension} 压缩包需要插件才能读取目录（当前内置解析只支持 zip）`,
    }
  }

  if (MP4_EXTENSIONS.has(extension)) return { kind: 'video', format: 'mp4', supported: true }
  if (EBML_EXTENSIONS.has(extension)) return { kind: 'video', format: 'webm', supported: true }

  if (UNSUPPORTED_VIDEO_EXTENSIONS.has(extension)) {
    return {
      kind: 'video',
      format: extension.slice(1),
      supported: false,
      error: `当前内置解析只读取 MP4 / MOV / WebM 容器，${extension} 需要插件`,
    }
  }

  return { kind: 'unsupported', format: extension ? extension.slice(1) : null, supported: false }
}

/* ---------------------------------------------------------------------------
 * LRU cache
 *
 * A Map keeps insertion order, so "delete then set" marks an entry as most
 * recently used. Records carry their own byte estimate because a ZIP listing can
 * be much larger than a PDF page count.
 * ------------------------------------------------------------------------- */

/** @type {Map<string, { result: object, bytes: number }>} */
const cache = new Map()
let cacheBytes = 0
const counters = { hits: 0, misses: 0, evictions: 0 }

function cacheKey(filePath, stat) {
  const normalised = process.platform === 'win32' ? filePath.toLowerCase() : filePath
  return `${normalised}|${stat.mtimeMs}|${stat.size}`
}

function recall(key) {
  const record = cache.get(key)
  if (!record) return null
  cache.delete(key)
  cache.set(key, record)
  return record
}

function remember(key, result) {
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8')
  const existing = cache.get(key)
  if (existing) {
    cache.delete(key)
    cacheBytes -= existing.bytes
  }
  cache.set(key, { result, bytes })
  cacheBytes += bytes

  while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = cache.get(oldestKey)
    cache.delete(oldestKey)
    cacheBytes -= oldest ? oldest.bytes : 0
    counters.evictions += 1
  }
}

/** Cache counters, used by tools/verify-previews.mjs and for diagnostics. */
function cacheStats() {
  return {
    entries: cache.size,
    bytes: cacheBytes,
    maxEntries: MAX_CACHE_ENTRIES,
    maxBytes: MAX_CACHE_BYTES,
    ...counters,
  }
}

function clearCache() {
  cache.clear()
  cacheBytes = 0
  counters.hits = 0
  counters.misses = 0
  counters.evictions = 0
}

/* ---------------------------------------------------------------------------
 * Shared helpers
 * ------------------------------------------------------------------------- */

/** Resolve, allowlist-check and stat one file. Failures are values. */
async function openSafeFile(target) {
  const safe = fsService.resolveSafe(target)
  if (!safe.ok) return { ok: false, result: { ok: false, reason: 'not-allowed', error: safe.reason } }

  let stat
  try {
    stat = await fsp.lstat(safe.path)
  } catch (error) {
    return { ok: false, result: { ok: false, reason: 'unreadable', error: error.message } }
  }
  if (!stat.isFile()) {
    return { ok: false, result: { ok: false, reason: 'not-a-file', error: '不是普通文件' } }
  }
  return { ok: true, safe, stat }
}

/** Read exactly `length` bytes at `position`, returning what was actually read. */
async function readAt(handle, position, length) {
  if (length <= 0) return Buffer.alloc(0)
  const buffer = Buffer.allocUnsafe(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  return buffer.subarray(0, bytesRead)
}

/** Format bytes for an error message. */
function megabyteLabel(bytes) {
  return `${Math.round(bytes / 1024 / 1024)}MB`
}

/* ---------------------------------------------------------------------------
 * PDF
 * ------------------------------------------------------------------------- */

/**
 * Read page count plus the document info dictionary from a PDF.
 *
 * The page count comes from the `/Type /Page` objects in the file. The `/Count`
 * of the page tree is the fallback for documents whose page objects live in
 * compressed object streams: object streams hide the `/Type /Page` literals, but
 * the pages tree's `/Count` is still reachable in the trailer chain. When
 * neither is readable the answer is `ok: false` — an encrypted or truncated PDF
 * does not get an invented number.
 *
 * @param {string} target
 * @returns {Promise<{
 *   ok: boolean, path?: string, size?: number, pageCount?: number | null,
 *   title?: string | null, author?: string | null, encrypted?: boolean,
 *   reason?: string, error?: string, cached?: boolean
 * }>}
 */
async function pdfInfo(target) {
  const opened = await openSafeFile(target)
  if (!opened.ok) return opened.result
  const { safe, stat } = opened

  const classified = classifyPreview(safe.path)
  if (classified.kind !== 'pdf') {
    return { ok: false, reason: 'not-a-pdf', error: '不是 PDF 文件' }
  }
  if (stat.size > MAX_PDF_BYTES) {
    return {
      ok: false,
      reason: 'too-large',
      error: `PDF 超过 ${megabyteLabel(MAX_PDF_BYTES)}，暂不解析元信息`,
      size: stat.size,
    }
  }

  const key = cacheKey(safe.path, stat)
  const cached = recall(key)
  if (cached) {
    counters.hits += 1
    return { ...cached.result, cached: true }
  }
  counters.misses += 1

  let data
  try {
    data = await fsp.readFile(safe.path)
  } catch (error) {
    return { ok: false, reason: 'unreadable', error: error.message }
  }

  // A conforming file starts with %PDF- within the first 1024 bytes; leading
  // junk is tolerated by readers, so allow it.
  if (!data.subarray(0, Math.min(data.length, 1024)).includes('%PDF-')) {
    return { ok: false, reason: 'not-a-pdf', error: '文件头不是 %PDF-' }
  }

  const text = data.toString('latin1')
  const encrypted = /\/Encrypt\s*(?:<<|\d+\s+\d+\s+R)/.test(text)

  let pageObjects = 0
  const pagePattern = /\/Type\s*\/Page(?![A-Za-z])/g
  while (pagePattern.exec(text) && pageObjects < 1_000_000) pageObjects += 1

  let countFromTree = 0
  const countPattern = /\/Count\s+(\d+)/g
  let countMatch
  while ((countMatch = countPattern.exec(text))) {
    const value = Number(countMatch[1])
    if (Number.isFinite(value) && value > countFromTree) countFromTree = value
  }

  const pageCount = pageObjects > 0 ? pageObjects : countFromTree > 0 ? countFromTree : null
  if (pageCount === null) {
    return {
      ok: false,
      reason: encrypted ? 'encrypted' : 'pages-unknown',
      error: encrypted ? 'PDF 已加密，读不到页数' : '读不到 PDF 的页数（可能已损坏）',
      size: stat.size,
      encrypted,
    }
  }

  const result = {
    ok: true,
    path: safe.path,
    size: stat.size,
    pageCount,
    title: extractPdfInfoString(text, 'Title'),
    author: extractPdfInfoString(text, 'Author'),
    encrypted,
  }
  remember(key, result)
  return { ...result, cached: false }
}

/**
 * Find `/Title (...)` or `/Author (...)` in a PDF and decode it.
 *
 * Only the value of the field itself is read: literal strings (with the standard
 * escapes) and hex strings are both supported, and a UTF-16BE payload gets the
 * BOM decoded properly. This is what makes Chinese titles survive.
 */
function extractPdfInfoString(text, field) {
  const pattern = new RegExp(`/${field}\\s*(\\((?:\\\\.|[^\\\\()])*\\)|<[0-9A-Fa-f\\s]*>)`)
  const match = pattern.exec(text)
  if (!match) return null
  const decoded = decodePdfString(match[1])
  if (!decoded) return null
  // Metadata is often copied from a camera or an export pipeline; trim the
  // padding without destroying meaningful inner spaces.
  const trimmed = decoded.replace(/\s+/g, ' ').trim()
  return trimmed ? trimmed.slice(0, 200) : null
}

function decodePdfString(raw) {
  if (raw.startsWith('<')) {
    const hex = raw.slice(1, -1).replace(/[^0-9A-Fa-f]/g, '')
    if (!hex) return null
    const bytes = Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex')
    return decodePdfBytes(bytes)
  }

  const body = raw.slice(1, -1)
  const bytes = []
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]
    if (character !== '\\') {
      bytes.push(body.charCodeAt(index) & 0xff)
      continue
    }
    const next = body[index + 1]
    if (next === undefined) break
    if (next === 'n') bytes.push(0x0a)
    else if (next === 'r') bytes.push(0x0d)
    else if (next === 't') bytes.push(0x09)
    else if (next === 'b') bytes.push(0x08)
    else if (next === 'f') bytes.push(0x0c)
    else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0))
    else if (/[0-7]/.test(next)) {
      // Up to three octal digits make one byte.
      let digits = next
      let cursor = index + 2
      while (digits.length < 3 && cursor < body.length && /[0-7]/.test(body[cursor])) {
        digits += body[cursor]
        cursor += 1
      }
      bytes.push(Number.parseInt(digits, 8) & 0xff)
      index = cursor - 1
      continue
    } else if (next === '\n') {
      // A backslash before a newline is a continuation, not content.
    } else {
      bytes.push(next.charCodeAt(0) & 0xff)
    }
    index += 1
  }
  return decodePdfBytes(Buffer.from(bytes))
}

/** PDF text strings are either UTF-16BE with a BOM or single-byte. */
function decodePdfBytes(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return bytes.subarray(2).swap16().toString('utf16le')
  }
  return bytes.toString('latin1')
}

/* ---------------------------------------------------------------------------
 * ZIP
 * ------------------------------------------------------------------------- */

/**
 * List a ZIP archive from its central directory.
 *
 * The central directory is the authoritative index: it carries names, sizes and
 * the directory bit, and it is reachable from the end-of-central-directory
 * record at the tail of the file. That makes listing possible without inflating
 * (or even reading) any entry data — which is exactly what the preview needs, and
 * why an archive with entries we could not decompress still lists correctly.
 *
 * ZIP64 is handled because 4GB+ archives are a normal thing to have on disk; a
 * ZIP64 archive whose sizes live in the extra field otherwise reads as 4GB.
 *
 * @param {string} target
 * @returns {Promise<{
 *   ok: boolean, path?: string, size?: number, format?: string,
 *   entries?: { name: string, size: number, compressedSize: number, dir: boolean }[],
 *   total?: number, totalSize?: number, truncated?: boolean, encrypted?: boolean,
 *   reason?: string, error?: string, cached?: boolean
 * }>}
 */
async function archiveList(target) {
  const opened = await openSafeFile(target)
  if (!opened.ok) return opened.result
  const { safe, stat } = opened

  const classified = classifyPreview(safe.path)
  if (classified.kind !== 'archive') {
    return { ok: false, reason: 'not-an-archive', error: '不是压缩包文件' }
  }
  if (!classified.supported) {
    return {
      ok: false,
      format: classified.format,
      reason: 'unsupported',
      error: classified.error ?? '暂不支持这种压缩包',
      size: stat.size,
    }
  }

  const key = cacheKey(safe.path, stat)
  const cached = recall(key)
  if (cached) {
    counters.hits += 1
    return { ...cached.result, cached: true }
  }
  counters.misses += 1

  let handle = null
  try {
    handle = await fsp.open(safe.path, 'r')
    const end = await readEndOfCentralDirectory(handle, stat.size)
    if (!end) {
      return {
        ok: false,
        reason: 'not-a-zip',
        error: '这不是可识别的 zip（找不到中央目录）',
        size: stat.size,
      }
    }

    // A zip with no entries is a valid archive: the EOCD is the whole file.
    if (end.total === 0 && end.cdSize === 0) {
      const empty = {
        ok: true,
        path: safe.path,
        size: stat.size,
        format: 'zip',
        entries: [],
        total: 0,
        totalSize: 0,
        truncated: false,
        encrypted: false,
      }
      remember(key, empty)
      return { ...empty, cached: false }
    }

    if (end.cdOffset >= stat.size || end.cdSize <= 0) {
      return { ok: false, reason: 'not-a-zip', error: 'zip 中央目录偏移越界', size: stat.size }
    }

    const directoryBytes = Math.min(end.cdSize, MAX_CENTRAL_DIRECTORY_BYTES)
    const directory = await readAt(handle, end.cdOffset, directoryBytes)
    const parsed = parseCentralDirectory(directory)

    const total = end.total > 0 ? end.total : parsed.entries.length
    const result = {
      ok: true,
      path: safe.path,
      size: stat.size,
      format: 'zip',
      entries: parsed.entries,
      total,
      totalSize: parsed.totalSize,
      // "Truncated" means: more entries exist than we listed, or the central
      // directory was larger than the read cap. The UI still shows what it has.
      truncated: parsed.entries.length < total || end.cdSize > directoryBytes,
      encrypted: parsed.encrypted,
    }
    remember(key, result)
    return { ...result, cached: false }
  } catch (error) {
    return { ok: false, reason: 'unreadable', error: error.message, size: stat.size }
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/** Locate the end-of-central-directory record, resolving the ZIP64 variant. */
async function readEndOfCentralDirectory(handle, fileSize) {
  if (fileSize < 22) return null
  // The record is 22 bytes plus at most 65535 bytes of comment.
  const windowSize = Math.min(fileSize, 65557 + 22)
  const start = fileSize - windowSize
  const tail = await readAt(handle, start, windowSize)
  if (tail.length < 22) return null

  let index = -1
  for (let cursor = tail.length - 22; cursor >= 0; cursor -= 1) {
    if (tail.readUInt32LE(cursor) === ZIP_SIGNATURE_EOCD) {
      index = cursor
      break
    }
  }
  if (index < 0) return null

  let total = tail.readUInt16LE(index + 10)
  let cdSize = tail.readUInt32LE(index + 12)
  let cdOffset = tail.readUInt32LE(index + 16)

  const needsZip64 = total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff
  if (needsZip64) {
    const locatorAt = index - 20
    if (locatorAt >= 0 && tail.readUInt32LE(locatorAt) === ZIP_SIGNATURE_EOCD64_LOCATOR) {
      const recordOffset = Number(tail.readBigUInt64LE(locatorAt + 8))
      const record = await readAt(handle, recordOffset, 56)
      if (record.length >= 56 && record.readUInt32LE(0) === ZIP_SIGNATURE_EOCD64) {
        total = Number(record.readBigUInt64LE(32))
        cdSize = Number(record.readBigUInt64LE(40))
        cdOffset = Number(record.readBigUInt64LE(48))
      }
    }
  }

  return { total, cdSize, cdOffset }
}

/** Walk central-directory records until the buffer ends or the cap is hit. */
function parseCentralDirectory(directory) {
  const records = parseCentralDirectoryRecords(directory)
  // The listing shape stays exactly what it was: the extra record fields
  // (method, localOffset) exist only for extraction, and the renderer never
  // receives them.
  return {
    entries: records.entries.map((entry) => ({
      name: entry.name,
      size: entry.size,
      compressedSize: entry.compressedSize,
      dir: entry.dir,
    })),
    totalSize: records.totalSize,
    encrypted: records.encrypted,
  }
}

/**
 * The same walk, keeping what is needed to *extract* an entry: the compression
 * method and the offset of its local header.
 *
 * This is the reusable half the Office reader uses — a `.docx` / `.xlsx` is a
 * ZIP, so it must not grow a second ZIP implementation. Behaviour (order, caps,
 * ZIP64 resolution, name decoding) is identical to the listing path.
 */
function parseCentralDirectoryRecords(directory) {
  const entries = []
  let totalSize = 0
  let encrypted = false
  let offset = 0

  while (offset + 46 <= directory.length && entries.length < MAX_ARCHIVE_ENTRIES) {
    if (directory.readUInt32LE(offset) !== ZIP_SIGNATURE_CENTRAL) break

    const flags = directory.readUInt16LE(offset + 8)
    const method = directory.readUInt16LE(offset + 10)
    let compressedSize = directory.readUInt32LE(offset + 20)
    let uncompressedSize = directory.readUInt32LE(offset + 24)
    const nameLength = directory.readUInt16LE(offset + 28)
    const extraLength = directory.readUInt16LE(offset + 30)
    const commentLength = directory.readUInt16LE(offset + 32)
    let localOffset = directory.readUInt32LE(offset + 42)

    const nameStart = offset + 46
    const extraStart = nameStart + nameLength
    const recordEnd = extraStart + extraLength + commentLength
    if (recordEnd > directory.length) break

    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      const extra = directory.subarray(extraStart, extraStart + extraLength)
      const resolved = readZip64Extra(extra, { uncompressedSize, compressedSize, localOffset })
      uncompressedSize = resolved.uncompressedSize
      compressedSize = resolved.compressedSize
      localOffset = resolved.localOffset
    }

    const rawName = directory.subarray(nameStart, nameStart + nameLength)
    const name = decodeZipName(rawName, (flags & ZIP_FLAG_UTF8) !== 0)
    const isDirectory = name.endsWith('/') || name.endsWith('\\')
    if (flags & ZIP_FLAG_ENCRYPTED) encrypted = true

    entries.push({
      name,
      size: uncompressedSize,
      compressedSize,
      dir: isDirectory,
      method,
      localOffset,
    })
    totalSize += uncompressedSize
    offset = recordEnd
  }

  return { entries, totalSize, encrypted }
}

/**
 * ZIP64 stores only the overflowing values, in a fixed order, inside extra field
 * 0x0001. Reading them in order is enough because we know which ones were
 * 0xffffffff.
 */
function readZip64Extra(extra, current) {
  let offset = 0
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset)
    const length = extra.readUInt16LE(offset + 2)
    const end = offset + 4 + length
    if (end > extra.length) break

    if (id === ZIP64_EXTRA_ID) {
      let cursor = offset + 4
      const resolved = { ...current }
      if (current.uncompressedSize === 0xffffffff && cursor + 8 <= end) {
        resolved.uncompressedSize = Number(extra.readBigUInt64LE(cursor))
        cursor += 8
      }
      if (current.compressedSize === 0xffffffff && cursor + 8 <= end) {
        resolved.compressedSize = Number(extra.readBigUInt64LE(cursor))
        cursor += 8
      }
      if (current.localOffset === 0xffffffff && cursor + 8 <= end) {
        resolved.localOffset = Number(extra.readBigUInt64LE(cursor))
      }
      return resolved
    }
    offset = end
  }
  return current
}

/**
 * ZIP entry names are UTF-8 only when the language-encoding flag says so; the
 * historical default is CP437. CP437 is not worth a table here, so non-flagged
 * names decode as latin1 — the common ASCII case is identical, and a name that
 * needs the real legacy code page is still listed, just with substituted bytes.
 */
function decodeZipName(rawName, utf8) {
  const decoded = utf8 ? rawName.toString('utf8') : rawName.toString('latin1')
  return decoded.replace(/\0/g, '').slice(0, 400)
}

/* ---------------------------------------------------------------------------
 * ZIP entry extraction (used by the Office reader)
 *
 * Listing a ZIP only needs the central directory. Reading a *part* out of it
 * needs three more things, and they are all in that directory: the compression
 * method, the compressed size and the offset of the local header. The local
 * header then says how long its name/extra fields are, so the payload starts at
 * a computed offset — no scanning and no trusting the header's own sizes.
 *
 * Office documents are ZIPs, so this is where `.docx` / `.xlsx` get their XML.
 * The caps matter more here than for a listing: inflating an attacker-chosen
 * part would be a zip bomb, so an entry is refused before it is decompressed.
 * ------------------------------------------------------------------------- */

const ZIP_SIGNATURE_LOCAL = 0x04034b50
const ZIP_METHOD_STORED = 0
const ZIP_METHOD_DEFLATE = 8
/** One XML part larger than this is not inflated at all. */
const MAX_OFFICE_PART_BYTES = 24 * 1024 * 1024
/** Total inflated bytes for one extraction call. */
const MAX_OFFICE_TOTAL_BYTES = 48 * 1024 * 1024
/** Entries one call may extract. The Office reader asks for a handful. */
const MAX_OFFICE_PARTS = 64

/**
 * Extract named entries from a ZIP container.
 *
 * Names that are not present are reported in `missing` instead of failing the
 * call: every Office reader has optional parts (`docProps/core.xml`, the shared
 * string table) and only one required one.
 *
 * @param {string} target
 * @param {string[]} names
 * @returns {Promise<{
 *   ok: boolean, path?: string, size?: number,
 *   entries?: Map<string, Buffer>, missing?: string[],
 *   reason?: string, error?: string
 * }>}
 */
async function extractZipEntries(target, names) {
  const opened = await openSafeFile(target)
  if (!opened.ok) return opened.result
  const { safe, stat } = opened

  const wanted = Array.isArray(names) ? names.slice(0, MAX_OFFICE_PARTS) : []
  if (!wanted.length) return { ok: false, reason: 'no-parts', error: '没有要读取的 zip 条目' }

  let handle = null
  try {
    handle = await fsp.open(safe.path, 'r')
    const end = await readEndOfCentralDirectory(handle, stat.size)
    if (!end || end.cdSize <= 0 || end.cdOffset >= stat.size) {
      return { ok: false, reason: 'not-a-zip', error: '这不是可识别的 zip（找不到中央目录）', size: stat.size }
    }

    const directoryBytes = Math.min(end.cdSize, MAX_CENTRAL_DIRECTORY_BYTES)
    const directory = await readAt(handle, end.cdOffset, directoryBytes)
    const parsed = parseCentralDirectoryRecords(directory)

    const wantedSet = new Set(wanted)
    const found = new Map()
    let totalBytes = 0

    for (const entry of parsed.entries) {
      if (entry.dir || !wantedSet.has(entry.name)) continue

      if (entry.size > MAX_OFFICE_PART_BYTES || entry.compressedSize > MAX_OFFICE_PART_BYTES) {
        return {
          ok: false,
          reason: 'too-large',
          size: stat.size,
          error: `${entry.name} 解压后超过 ${megabyteLabel(MAX_OFFICE_PART_BYTES)}，暂不解析`,
        }
      }
      if (totalBytes + entry.size > MAX_OFFICE_TOTAL_BYTES) {
        return {
          ok: false,
          reason: 'too-large',
          size: stat.size,
          error: `需要解压的 XML 合计超过 ${megabyteLabel(MAX_OFFICE_TOTAL_BYTES)}，暂不解析`,
        }
      }

      const extracted = await readZipEntryData(handle, stat.size, entry)
      if (!extracted.ok) {
        return {
          ok: false,
          reason: extracted.reason,
          size: stat.size,
          error: `${entry.name}：${extracted.error}`,
        }
      }
      found.set(entry.name, extracted.data)
      totalBytes += extracted.data.length
    }

    return {
      ok: true,
      path: safe.path,
      size: stat.size,
      entries: found,
      missing: wanted.filter((name) => !found.has(name)),
    }
  } catch (error) {
    return { ok: false, reason: 'unreadable', error: error.message, size: stat.size }
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/** Read one entry's payload through its local header and inflate it. */
async function readZipEntryData(handle, fileSize, entry) {
  if (entry.localOffset < 0 || entry.localOffset + 30 > fileSize) {
    return { ok: false, reason: 'bad-entry', error: '本地文件头偏移越界，文件可能已损坏' }
  }

  const header = await readAt(handle, entry.localOffset, 30)
  if (header.length < 30 || header.readUInt32LE(0) !== ZIP_SIGNATURE_LOCAL) {
    return { ok: false, reason: 'bad-entry', error: '本地文件头签名不对，文件可能已损坏' }
  }

  const nameLength = header.readUInt16LE(26)
  const extraLength = header.readUInt16LE(28)
  const dataStart = entry.localOffset + 30 + nameLength + extraLength
  if (dataStart + entry.compressedSize > fileSize) {
    return { ok: false, reason: 'bad-entry', error: '压缩数据越界，文件可能已损坏' }
  }

  const raw = await readAt(handle, dataStart, entry.compressedSize)
  if (raw.length !== entry.compressedSize) {
    return { ok: false, reason: 'bad-entry', error: '压缩数据读不完整，文件可能已损坏' }
  }

  if (entry.method === ZIP_METHOD_STORED) return { ok: true, data: raw }

  if (entry.method === ZIP_METHOD_DEFLATE) {
    try {
      return {
        ok: true,
        // `maxOutputLength` is the second line of defence: the central
        // directory's uncompressed size is attacker-controlled, so a lying
        // header must not be able to make zlib produce gigabytes.
        data: zlib.inflateRawSync(raw, { maxOutputLength: entry.size + 1024 }),
      }
    } catch (error) {
      return { ok: false, reason: 'inflate-failed', error: `解压失败：${error.message}` }
    }
  }

  return {
    ok: false,
    reason: 'unsupported-compression',
    error: `不支持的压缩方法 ${entry.method}（只支持 stored / deflate）`,
  }
}

/* ---------------------------------------------------------------------------
 * Video
 * ------------------------------------------------------------------------- */

/**
 * Duration and frame size from a video container header.
 *
 * MP4/MOV: walk the top-level boxes to `moov`, then read `mvhd` (timescale +
 * duration) and the first `tkhd` (width + height, 16.16 fixed). Only headers are
 * read, so a 4GB recording costs a few kilobytes of IO.
 *
 * WebM/MKV: walk the EBML tree to Segment/Info (`TimecodeScale`, `Duration`) and
 * Segment/Tracks/TrackEntry/Video (`PixelWidth`, `PixelHeight`).
 *
 * If the index is missing or not where the container says it is, the answer is
 * `ok: false` with a reason. A fake or truncated file therefore degrades to "we
 * cannot measure this", never to a made-up 0:00.
 *
 * @param {string} target
 * @returns {Promise<{
 *   ok: boolean, path?: string, size?: number, format?: string,
 *   durationMs?: number | null, width?: number | null, height?: number | null,
 *   reason?: string, error?: string, cached?: boolean
 * }>}
 */
async function videoInfo(target) {
  const opened = await openSafeFile(target)
  if (!opened.ok) return opened.result
  const { safe, stat } = opened

  const classified = classifyPreview(safe.path)
  if (classified.kind !== 'video') {
    return { ok: false, reason: 'not-a-video', error: '不是视频文件' }
  }
  if (!classified.supported) {
    return {
      ok: false,
      format: classified.format,
      reason: 'unsupported',
      error: classified.error ?? '暂不支持这种视频容器',
      size: stat.size,
    }
  }

  const key = cacheKey(safe.path, stat)
  const cached = recall(key)
  if (cached) {
    counters.hits += 1
    return { ...cached.result, cached: true }
  }
  counters.misses += 1

  let handle = null
  try {
    handle = await fsp.open(safe.path, 'r')
    const measured =
      classified.format === 'webm'
        ? await measureMatroska(handle, stat.size)
        : await measureIsoMedia(handle, stat.size)

    if (!measured) {
      return {
        ok: false,
        format: classified.format,
        reason: classified.format === 'webm' ? 'unparsed' : 'no-moov',
        error:
          classified.format === 'webm'
            ? '读不到 WebM 的时长与画面尺寸（可能是流式录制或文件损坏）'
            : '读不到视频的索引（moov），取不到时长与画面尺寸',
        size: stat.size,
      }
    }

    const result = {
      ok: true,
      path: safe.path,
      size: stat.size,
      format: classified.format,
      durationMs: measured.durationMs,
      width: measured.width,
      height: measured.height,
    }
    remember(key, result)
    return { ...result, cached: false }
  } catch (error) {
    return { ok: false, reason: 'unreadable', error: error.message, size: stat.size }
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/* ---- ISO base media (MP4 / MOV) --------------------------------------- */

/** Read one box header at `offset`. Returns null for a malformed header. */
async function readBoxHeader(handle, offset, fileSize) {
  const head = await readAt(handle, offset, 16)
  if (head.length < 8) return null

  let size = head.readUInt32BE(0)
  const type = head.toString('latin1', 4, 8)
  let headerSize = 8

  if (size === 1) {
    if (head.length < 16) return null
    size = Number(head.readBigUInt64BE(8))
    headerSize = 16
  } else if (size === 0) {
    // A zero size means "this box runs to the end of the file".
    size = fileSize - offset
  }

  if (!Number.isFinite(size) || size < headerSize) return null
  return { offset, size, headerSize, type }
}

/**
 * Walk top-level boxes looking for `moov`.
 *
 * Only headers are read while skipping. Some encoders put `moov` after a huge
 * `mdat` (that is what "not fast-start" means), so the walk is by offset, not by
 * reading the file front to back.
 */
async function findTopLevelBox(handle, fileSize, want) {
  let offset = 0
  for (let guard = 0; guard < 512 && offset + 8 <= fileSize; guard += 1) {
    const box = await readBoxHeader(handle, offset, fileSize)
    if (!box) return null
    if (box.type === want) return box
    offset += box.size
  }
  return null
}

async function measureIsoMedia(handle, fileSize) {
  let moov = await findTopLevelBox(handle, fileSize, 'moov')

  // Tolerate a truncated first box walk: search the tail for the atom too.
  if (!moov) {
    moov = await findBoxInTail(handle, fileSize, 'moov')
    if (!moov) return null
  }

  const payloadLength = Math.min(moov.size - moov.headerSize, MAX_VIDEO_PROBE_BYTES)
  const payload = await readAt(handle, moov.offset + moov.headerSize, payloadLength)
  if (!payload.length) return null

  const children = childBoxes(payload)

  let durationMs = null
  const mvhd = children.find((box) => box.type === 'mvhd')
  if (mvhd) {
    const content = payload.subarray(mvhd.payloadStart, mvhd.payloadEnd)
    const version = content.length ? content[0] : 0
    if (version === 1 && content.length >= 32) {
      const timescale = content.readUInt32BE(20)
      const duration = Number(content.readBigUInt64BE(24))
      if (timescale > 0 && duration > 0) durationMs = Math.round((duration / timescale) * 1000)
    } else if (content.length >= 20) {
      const timescale = content.readUInt32BE(12)
      const duration = content.readUInt32BE(16)
      if (timescale > 0 && duration > 0) durationMs = Math.round((duration / timescale) * 1000)
    }
  }

  let width = null
  let height = null
  for (const box of children) {
    if (box.type !== 'trak') continue
    const track = payload.subarray(box.payloadStart, box.payloadEnd)
    const tkhd = childBoxes(track).find((child) => child.type === 'tkhd')
    if (!tkhd) continue
    const content = track.subarray(tkhd.payloadStart, tkhd.payloadEnd)
    const version = content.length ? content[0] : 0
    // width/height are the last two 32-bit fields; offsets differ by version.
    const at = version === 1 ? 88 : 76
    if (content.length >= at + 8) {
      const candidateWidth = content.readUInt32BE(at) / 65536
      const candidateHeight = content.readUInt32BE(at + 4) / 65536
      if (candidateWidth > 0 && candidateHeight > 0) {
        width = Math.round(candidateWidth)
        height = Math.round(candidateHeight)
        break
      }
    }
  }

  if (durationMs === null && (width === null || height === null)) return null
  return { durationMs, width, height }
}

/** Find a top-level box signature in the last few MB of the file. */
async function findBoxInTail(handle, fileSize, type) {
  const windowSize = Math.min(fileSize, 16 * 1024 * 1024)
  if (windowSize < 8) return null
  const tail = await readAt(handle, fileSize - windowSize, windowSize)
  const signature = Buffer.from(type, 'latin1')
  let index = tail.lastIndexOf(signature)
  while (index > 4) {
    const boxStart = index - 4
    const offset = fileSize - windowSize + boxStart
    const size = tail.readUInt32BE(boxStart)
    // Trust the header only when the box really fits the file.
    if (size >= 8 && size <= fileSize - offset) {
      return { offset, size, headerSize: 8, type }
    }
    index = index > 0 ? tail.lastIndexOf(signature, index - 1) : -1
  }
  return null
}

/** Split a box payload into its child boxes (bounded, tolerant of truncation). */
function childBoxes(buffer) {
  const boxes = []
  let offset = 0
  while (offset + 8 <= buffer.length && boxes.length < 256) {
    let size = buffer.readUInt32BE(offset)
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    let headerSize = 8
    if (size === 1) {
      if (offset + 16 > buffer.length) break
      size = Number(buffer.readBigUInt64BE(offset + 8))
      headerSize = 16
    } else if (size === 0) {
      size = buffer.length - offset
    }
    if (size < headerSize || offset + size > buffer.length) break
    boxes.push({ type, payloadStart: offset + headerSize, payloadEnd: offset + size })
    offset += size
  }
  return boxes
}

/* ---- Matroska / WebM (EBML) ------------------------------------------- */

/**
 * Read one EBML element id. Ids keep their marker bit, so the four bytes of
 * Segment (18 53 80 67) read as 0x18538067.
 */
function readEbmlId(buffer, offset) {
  if (offset >= buffer.length) return null
  const first = buffer[offset]
  let length = 1
  if (first & 0x80) length = 1
  else if (first & 0x40) length = 2
  else if (first & 0x20) length = 3
  else if (first & 0x10) length = 4
  else return null
  if (offset + length > buffer.length) return null

  let id = 0
  for (let index = 0; index < length; index += 1) id = id * 256 + buffer[offset + index]
  return { id, length }
}

/** Read a size vint: the marker bit is dropped, so 0x81 means 1. */
function readEbmlSize(buffer, offset) {
  if (offset >= buffer.length) return null
  const first = buffer[offset]
  if (first === 0) return null
  let length = 1
  let mask = 0x80
  while (length <= 8 && !(first & mask)) {
    mask >>= 1
    length += 1
  }
  if (length > 8 || offset + length > buffer.length) return null

  let value = first & (mask - 1)
  let allOnes = value === mask - 1
  for (let index = 1; index < length; index += 1) {
    const byte = buffer[offset + index]
    value = value * 256 + byte
    if (byte !== 0xff) allOnes = false
  }
  // An all-ones size means "unknown length" (live streams); treat it as
  // "until the end of what we read".
  return { value: allOnes ? null : value, length }
}

/** Iterate the elements inside a buffer. Unreadable elements end the walk. */
function ebmlElements(buffer) {
  const elements = []
  let offset = 0
  while (offset < buffer.length && elements.length < 512) {
    const id = readEbmlId(buffer, offset)
    if (!id) break
    const size = readEbmlSize(buffer, offset + id.length)
    if (!size) break
    const payloadStart = offset + id.length + size.length
    const payloadEnd = size.value === null ? buffer.length : payloadStart + size.value
    if (payloadEnd > buffer.length) break
    elements.push({ id: id.id, payloadStart, payloadEnd })
    offset = payloadEnd
  }
  return elements
}

const EBML_ID = {
  segment: 0x18538067,
  info: 0x1549a966,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  video: 0xe0,
  timecodeScale: 0x2ad7b1,
  duration: 0x4489,
  pixelWidth: 0xb0,
  pixelHeight: 0xba,
}

async function measureMatroska(handle, fileSize) {
  // Info and Tracks sit near the front in every real file; 2MB is far more than
  // a header needs and keeps this a bounded read.
  const probeLength = Math.min(fileSize, 2 * 1024 * 1024)
  const probe = await readAt(handle, 0, probeLength)
  if (!probe.length) return null

  const top = ebmlElements(probe)
  const segment = top.find((element) => element.id === EBML_ID.segment)
  if (!segment) return null

  const segmentBody = probe.subarray(segment.payloadStart, segment.payloadEnd)
  const children = ebmlElements(segmentBody)

  let durationMs = null
  const info = children.find((element) => element.id === EBML_ID.info)
  if (info) {
    const body = segmentBody.subarray(info.payloadStart, info.payloadEnd)
    const fields = ebmlElements(body)
    const scaleElement = fields.find((element) => element.id === EBML_ID.timecodeScale)
    const durationElement = fields.find((element) => element.id === EBML_ID.duration)
    // TimecodeScale is in nanoseconds and defaults to one millisecond.
    let timecodeScale = 1_000_000
    if (scaleElement) {
      const raw = body.subarray(scaleElement.payloadStart, scaleElement.payloadEnd)
      if (raw.length > 0 && raw.length <= 8) timecodeScale = Number(readEbmlUInt(raw))
    }
    if (durationElement) {
      const raw = body.subarray(durationElement.payloadStart, durationElement.payloadEnd)
      const duration = readEbmlFloat(raw)
      if (duration !== null && duration > 0 && timecodeScale > 0) {
        durationMs = Math.round((duration * timecodeScale) / 1_000_000)
      }
    }
  }

  let width = null
  let height = null
  const tracks = children.find((element) => element.id === EBML_ID.tracks)
  if (tracks) {
    const tracksBody = segmentBody.subarray(tracks.payloadStart, tracks.payloadEnd)
    for (const trackEntry of ebmlElements(tracksBody)) {
      if (trackEntry.id !== EBML_ID.trackEntry) continue
      const entryBody = tracksBody.subarray(trackEntry.payloadStart, trackEntry.payloadEnd)
      const video = ebmlElements(entryBody).find((element) => element.id === EBML_ID.video)
      if (!video) continue
      const videoBody = entryBody.subarray(video.payloadStart, video.payloadEnd)
      const fields = ebmlElements(videoBody)
      const widthElement = fields.find((element) => element.id === EBML_ID.pixelWidth)
      const heightElement = fields.find((element) => element.id === EBML_ID.pixelHeight)
      if (widthElement) {
        width = Number(readEbmlUInt(videoBody.subarray(widthElement.payloadStart, widthElement.payloadEnd)))
      }
      if (heightElement) {
        height = Number(readEbmlUInt(videoBody.subarray(heightElement.payloadStart, heightElement.payloadEnd)))
      }
      if (width || height) break
    }
  }

  if (durationMs === null && !width && !height) return null
  return { durationMs, width: width || null, height: height || null }
}

function readEbmlUInt(buffer) {
  let value = 0
  for (const byte of buffer) value = value * 256 + byte
  return value
}

function readEbmlFloat(buffer) {
  if (buffer.length === 4) return buffer.readFloatBE(0)
  if (buffer.length === 8) return buffer.readDoubleBE(0)
  return null
}

/* ---------------------------------------------------------------------------
 * Office documents
 *
 * A `.docx` / `.xlsx` is a ZIP of XML parts, so this module owns the container
 * (classification + extraction) and `office-preview.cjs` owns the XML. The
 * require is lazy and inside the function on purpose: office-preview.cjs needs
 * `extractZipEntries` from here, and a top-level require in both directions
 * would make the load order decide whether one of them sees a half-built module.
 * ------------------------------------------------------------------------- */

/**
 * @param {string} target
 * @returns {Promise<{
 *   ok: boolean, format?: string, path?: string, size?: number,
 *   title?: string | null, paragraphs?: string[], headings?: object[], blocks?: object[],
 *   wordCount?: number, charCount?: number, truncated?: boolean,
 *   sheets?: object[], sheetCount?: number, sheetsTruncated?: boolean,
 *   reason?: string, error?: string
 * }>}
 */
async function officeInfo(target) {
  const classified = classifyPreview(target)
  if (classified.kind !== 'office') {
    return { ok: false, reason: 'not-an-office-file', error: '不是 Office 文档' }
  }
  if (!classified.supported) {
    return {
      ok: false,
      format: classified.format,
      reason: 'unsupported',
      error: classified.error ?? '暂不支持这种 Office 格式',
    }
  }

  const office = require('./office-preview.cjs')
  if (classified.format === 'docx') return office.docxInfo(target)
  if (classified.format === 'xlsx') return office.xlsxInfo(target)
  return {
    ok: false,
    format: classified.format,
    reason: 'unsupported',
    error: '暂不支持这种 Office 格式',
  }
}

/* ---------------------------------------------------------------------------
 * Opening in the system application
 *
 * The renderer never gets a `src` it could load: this channel hands the file to
 * the OS instead. `shell.openPath` returns an error string on failure (it does
 * not throw), and every path is re-checked against the allowlist first.
 * ------------------------------------------------------------------------- */

/**
 * @param {string} target
 * @returns {Promise<{ ok: boolean, path?: string, opened?: boolean, message?: string, reason?: string, error?: string }>}
 */
async function openPath(target) {
  const opened = await openSafeFile(target)
  if (!opened.ok) return opened.result
  const { safe } = opened

  // Verification hook: the acceptance suite must not launch a PDF reader on the
  // machine. Nothing else reads this switch, and it cannot open anything.
  if (process.env.WEAVE_PREVIEW_NO_OPEN === '1') {
    return { ok: true, path: safe.path, opened: false, message: '测试模式：已校验路径，未真正打开' }
  }

  const { shell } = require('electron')
  try {
    const failure = await shell.openPath(safe.path)
    if (failure) return { ok: false, reason: 'open-failed', error: failure, path: safe.path }
    return { ok: true, path: safe.path, opened: true, message: '已交给系统默认应用打开' }
  } catch (error) {
    return { ok: false, reason: 'open-failed', error: error.message, path: safe.path }
  }
}

module.exports = {
  pdfInfo,
  archiveList,
  videoInfo,
  officeInfo,
  openPath,
  classifyPreview,
  extractZipEntries,
  parseCentralDirectoryRecords,
  cacheStats,
  clearCache,
  MAX_PDF_BYTES,
  MAX_ARCHIVE_ENTRIES,
  MAX_OFFICE_PART_BYTES,
}
