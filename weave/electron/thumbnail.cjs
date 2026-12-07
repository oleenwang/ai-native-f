// Thumbnail and image-metadata service for the Electron main process.
//
// The photo wall, the icon grid and the content view show real previews, so the
// main process needs two bounded, cheap operations:
//
//   thumbnail(path, maxSize)  a small data URL produced by the OS codecs
//   imageMetadata(path)       the pixel size plus an EXIF summary
//
// Three rules keep this safe and fast enough to call while scrolling:
//
//   1. Every path goes through fs-service's allowlist, exactly like the file
//      panes. The renderer can never reach a path the user cannot browse.
//   2. Decoding is Electron's nativeImage, so the platform codecs handle
//      PNG / JPEG / WebP / HEIC / AVIF instead of a hand-written decoder in JS.
//   3. Results live in an LRU keyed by (path, mtime, size, maxSize). Scrolling
//      back and forth does not re-decode, but an edited photo changes its mtime
//      and therefore misses the cache — stale thumbnails are impossible.
//
// Oversized files are skipped rather than retried: a 200MB file that happens to
// end in .png must not stall the main process while a pane renders.

const fsp = require('node:fs/promises')
const path = require('node:path')
const fsService = require('./fs-service.cjs')

/** Files larger than this never get decoded; the UI keeps its placeholder. */
const MAX_FILE_BYTES = 20 * 1024 * 1024
/** LRU bounds — whichever limit is reached first triggers eviction. */
const MAX_CACHE_ENTRIES = 500
const MAX_CACHE_BYTES = 100 * 1024 * 1024
/** Requested edge is clamped so a caller cannot ask for a full-size decode. */
const MIN_SIZE = 16
const MAX_SIZE = 1024
const DEFAULT_SIZE = 192
/** Enough for image headers plus a JPEG APP1 (EXIF) segment. */
const HEADER_BYTES = 256 * 1024

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.jpe',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.avif',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
])

const FORMAT_BY_EXTENSION = {
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.jpe': 'jpeg',
  '.gif': 'gif',
  '.webp': 'webp',
  '.bmp': 'bmp',
  '.ico': 'ico',
  '.avif': 'avif',
  '.tif': 'tiff',
  '.tiff': 'tiff',
  '.heic': 'heic',
  '.heif': 'heif',
}

/** True when the extension is one the renderer treats as an image. */
function isImagePath(target) {
  return IMAGE_EXTENSIONS.has(path.extname(String(target ?? '')).toLowerCase())
}

function formatForPath(target) {
  return FORMAT_BY_EXTENSION[path.extname(String(target ?? '')).toLowerCase()] ?? null
}

function clampSize(value) {
  const size = Math.round(Number(value))
  if (!Number.isFinite(size) || size <= 0) return DEFAULT_SIZE
  return Math.min(MAX_SIZE, Math.max(MIN_SIZE, size))
}

/* ---------------------------------------------------------------------------
 * LRU cache
 *
 * A Map keeps insertion order, so "delete then set" is enough to mark a record
 * as most recently used, and `keys().next()` is the least recently used one.
 * Records carry their own byte estimate because a data URL can be large and a
 * count-only bound would let 500 giant thumbnails sit in memory.
 * ------------------------------------------------------------------------- */

/** @type {Map<string, { dataUrl: string, width: number, height: number, sourceWidth: number | null, sourceHeight: number | null, bytes: number }>} */
const cache = new Map()
let cacheBytes = 0
const counters = { hits: 0, misses: 0, evictions: 0 }

function cacheKey(filePath, stat, maxSize) {
  const normalised = process.platform === 'win32' ? filePath.toLowerCase() : filePath
  // mtime + size in the key: rewriting the image invalidates the entry by
  // construction, without a separate invalidation pass.
  return `${normalised}|${stat.mtimeMs}|${stat.size}|${maxSize}`
}

function recall(key) {
  const record = cache.get(key)
  if (!record) return null
  cache.delete(key)
  cache.set(key, record)
  return record
}

function remember(key, record) {
  const existing = cache.get(key)
  if (existing) {
    cache.delete(key)
    cacheBytes -= existing.bytes
  }
  cache.set(key, record)
  cacheBytes += record.bytes

  while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = cache.get(oldestKey)
    cache.delete(oldestKey)
    cacheBytes -= oldest ? oldest.bytes : 0
    counters.evictions += 1
  }
}

/** Cache counters, used by tools/verify-thumbnails.mjs and for diagnostics. */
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
 * Thumbnails
 * ------------------------------------------------------------------------- */

/**
 * Generate (or recall) a thumbnail for an image.
 *
 * Always resolves; failures are values, because a pane must render a
 * placeholder rather than throw on one unreadable file.
 *
 * @param {string} target
 * @param {number} [maxSize]
 * @returns {Promise<{ ok: boolean, reason?: string, error?: string, dataUrl?: string, width?: number, height?: number, sourceWidth?: number | null, sourceHeight?: number | null, size?: number, cached?: boolean }>}
 */
async function thumbnail(target, maxSize = DEFAULT_SIZE) {
  const size = clampSize(maxSize)

  const safe = fsService.resolveSafe(target)
  if (!safe.ok) return { ok: false, reason: 'not-allowed', error: safe.reason }

  if (!isImagePath(safe.path)) {
    return { ok: false, reason: 'not-an-image', error: '不是图片文件' }
  }

  let stat
  try {
    stat = await fsp.lstat(safe.path)
  } catch (error) {
    return { ok: false, reason: 'stat-failed', error: error.message }
  }
  if (!stat.isFile()) return { ok: false, reason: 'not-a-file', error: '不是普通文件' }
  if (stat.size > MAX_FILE_BYTES) {
    return {
      ok: false,
      reason: 'too-large',
      error: `文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB，不生成缩略图`,
      size: stat.size,
    }
  }

  const key = cacheKey(safe.path, stat, size)
  const cached = recall(key)
  if (cached) {
    counters.hits += 1
    return {
      ok: true,
      dataUrl: cached.dataUrl,
      width: cached.width,
      height: cached.height,
      sourceWidth: cached.sourceWidth,
      sourceHeight: cached.sourceHeight,
      size: stat.size,
      cached: true,
    }
  }

  counters.misses += 1
  const meta = await readMetadata(safe.path)
  // Never upscale: a 100×60 photo requested at 320 would come back as a larger
  // thumbnail carrying no extra information, just more bytes over IPC.
  const decodeSize = clampSize(Math.min(size, Math.max(meta?.width || size, meta?.height || size)))
  const decoded = await decodeThumbnail(safe.path, decodeSize)
  if (!decoded) return { ok: false, reason: 'decode-failed', error: '无法解码这张图片' }

  const dataUrl = decoded.toDataURL()
  if (!dataUrl) return { ok: false, reason: 'decode-failed', error: '无法编码缩略图' }

  const dims = decoded.getSize()
  const record = {
    dataUrl,
    width: dims.width,
    height: dims.height,
    sourceWidth: meta?.width ?? null,
    sourceHeight: meta?.height ?? null,
    bytes: dataUrl.length,
  }
  remember(key, record)

  return {
    ok: true,
    dataUrl: record.dataUrl,
    width: record.width,
    height: record.height,
    sourceWidth: record.sourceWidth,
    sourceHeight: record.sourceHeight,
    size: stat.size,
    cached: false,
  }
}

/**
 * Decode an image to at most `size` on its longest edge.
 *
 * `createThumbnailFromPath` is the fast path: it asks the OS thumbnail provider
 * (which is also why some formats decode there that nativeImage alone cannot
 * read). The in-process decoder is the fallback for platforms without a
 * provider, so the feature degrades instead of disappearing.
 */
async function decodeThumbnail(filePath, size) {
  const { nativeImage } = require('electron')

  try {
    const thumb = await nativeImage.createThumbnailFromPath(filePath, { width: size, height: size })
    if (thumb && !thumb.isEmpty()) return fitWithin(thumb, size)
  } catch {
    /* no shell thumbnail provider: fall through */
  }

  try {
    const decoded = nativeImage.createFromPath(filePath)
    if (decoded && !decoded.isEmpty()) return fitWithin(decoded, size)
  } catch {
    /* undecodable: report a value, not an exception */
  }

  return null
}

/** Scale a NativeImage down so its longest edge is at most `size`. */
function fitWithin(image, size) {
  const { width, height } = image.getSize()
  const longest = Math.max(width, height)
  if (!longest || longest <= size) return image
  const scale = size / longest
  return image.resize({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    quality: 'good',
  })
}

/* ---------------------------------------------------------------------------
 * Image metadata (pixel size + EXIF summary)
 *
 * Header parsing instead of a full decode: the content view asks this for every
 * visible image row, and decoding a 12MP JPEG per row would make the view crawl.
 * Only the first HEADER_BYTES are read, and only the formats the UI actually
 * meets are handled. A format we cannot measure still reports its kind, so the
 * UI shows something honest rather than "unknown".
 * ------------------------------------------------------------------------- */

/**
 * Pixel size and camera summary for an image file.
 *
 * @param {string} target
 * @returns {Promise<{ ok: boolean, reason?: string, error?: string, path?: string, size?: number, format?: string | null, width?: number | null, height?: number | null, exif?: object | null, summary?: string }>}
 */
async function imageMetadata(target) {
  const safe = fsService.resolveSafe(target)
  if (!safe.ok) return { ok: false, reason: 'not-allowed', error: safe.reason }
  if (!isImagePath(safe.path)) return { ok: false, reason: 'not-an-image', error: '不是图片文件' }

  let stat
  try {
    stat = await fsp.lstat(safe.path)
  } catch (error) {
    return { ok: false, reason: 'stat-failed', error: error.message }
  }
  if (!stat.isFile()) return { ok: false, reason: 'not-a-file', error: '不是普通文件' }
  if (stat.size > MAX_FILE_BYTES) {
    return {
      ok: false,
      reason: 'too-large',
      error: `文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB，不读取元信息`,
      size: stat.size,
    }
  }

  const header = await readHeader(safe.path)
  if (!header || !header.length) {
    return { ok: false, reason: 'read-failed', error: '无法读取文件头' }
  }

  const info = sniff(header) ?? { format: formatForPath(safe.path), width: null, height: null, exif: null }
  return {
    ok: true,
    path: safe.path,
    size: stat.size,
    format: info.format,
    width: info.width ?? null,
    height: info.height ?? null,
    exif: info.exif ?? null,
    summary: buildSummary(info),
  }
}

async function readMetadata(filePath) {
  const header = await readHeader(filePath)
  if (!header || !header.length) return null
  return sniff(header)
}

async function readHeader(filePath) {
  let handle = null
  try {
    handle = await fsp.open(filePath, 'r')
    const buffer = Buffer.allocUnsafe(HEADER_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0)
    return buffer.subarray(0, bytesRead)
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/** Identify the container from its magic bytes and measure it. */
function sniff(buffer) {
  if (buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47) {
    return { format: 'png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), exif: null }
  }
  if (buffer.length >= 10 && buffer.toString('latin1', 0, 3) === 'GIF') {
    return { format: 'gif', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8), exif: null }
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    return jpegInfo(buffer)
  }
  if (buffer.length >= 26 && buffer.toString('latin1', 0, 2) === 'BM') {
    return {
      format: 'bmp',
      width: Math.abs(buffer.readInt32LE(18)),
      height: Math.abs(buffer.readInt32LE(22)),
      exif: null,
    }
  }
  if (buffer.length >= 30 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    return webpInfo(buffer)
  }
  if (buffer.length >= 8 && (buffer.toString('latin1', 0, 4) === 'II*\0' || buffer.toString('latin1', 0, 4) === 'MM\0*')) {
    return tiffInfo(buffer)
  }
  return null
}

/** Walk the JPEG marker chain to the frame header and the EXIF segment. */
function jpegInfo(buffer) {
  const info = { format: 'jpeg', width: null, height: null, exif: null }
  let offset = 2

  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1]
    if (marker === 0xff) {
      offset += 1
      continue
    }
    // Standalone markers carry no length field.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    // Start of scan / end of image: the dimensions come before these.
    if (marker === 0xd9 || marker === 0xda) break

    const segmentLength = buffer.readUInt16BE(offset + 2)
    if (segmentLength < 2) break
    const payload = offset + 4
    const segmentEnd = offset + 2 + segmentLength
    if (segmentEnd > buffer.length) break

    // SOF0..SOF15 except DHT, JPG, DAC: the frame header carries the size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (payload + 5 <= buffer.length) {
        info.height = buffer.readUInt16BE(payload + 1)
        info.width = buffer.readUInt16BE(payload + 3)
      }
    } else if (marker === 0xe1 && buffer.toString('latin1', payload, Math.min(payload + 6, segmentEnd)) === 'Exif\0\0') {
      const parsed = parseTiffTags(buffer, payload + 6, segmentEnd)
      if (parsed) info.exif = buildExif(parsed.tags, buffer, parsed.little)
    }

    offset = segmentEnd
  }

  return info
}

function readUInt24LE(buffer, offset) {
  return buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16)
}

function webpInfo(buffer) {
  const chunk = buffer.toString('latin1', 12, 16)
  if (chunk === 'VP8X') {
    if (buffer.length < 30) return { format: 'webp', width: null, height: null, exif: null }
    return { format: 'webp', width: readUInt24LE(buffer, 24) + 1, height: readUInt24LE(buffer, 27) + 1, exif: null }
  }
  if (chunk === 'VP8L') {
    if (buffer.length < 25) return { format: 'webp', width: null, height: null, exif: null }
    const bits = buffer.readUInt32LE(20 + 1)
    return { format: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, exif: null }
  }
  if (chunk === 'VP8 ') {
    if (buffer.length < 30) return { format: 'webp', width: null, height: null, exif: null }
    return {
      format: 'webp',
      width: buffer.readUInt16LE(26) & 0x3fff,
      height: buffer.readUInt16LE(28) & 0x3fff,
      exif: null,
    }
  }
  return { format: 'webp', width: null, height: null, exif: null }
}

function tiffInfo(buffer) {
  const parsed = parseTiffTags(buffer, 0, buffer.length)
  if (!parsed) return { format: 'tiff', width: null, height: null, exif: null }
  return {
    format: 'tiff',
    width: readTagNumber(buffer, parsed.tags.get(0x0100), parsed.little),
    height: readTagNumber(buffer, parsed.tags.get(0x0101), parsed.little),
    exif: buildExif(parsed.tags, buffer, parsed.little),
  }
}

/* ---- A deliberately small TIFF/EXIF reader ---------------------------- */

const TIFF_TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 }
/** Tags worth showing in a one-line summary. */
const EXIF_EXIF_IFD = 0x8769
const EXIF_TAGS = {
  make: 0x010f,
  model: 0x0110,
  orientation: 0x0112,
  dateTime: 0x0132,
  dateTimeOriginal: 0x9003,
  exposureTime: 0x829a,
  fNumber: 0x829d,
  iso: 0x8827,
  focalLength: 0x920a,
}

function readUInt16(buffer, offset, little) {
  return little ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset)
}

function readUInt32(buffer, offset, little) {
  return little ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset)
}

function parseTiffTags(buffer, start, end) {
  if (start + 8 > buffer.length || start + 8 > end) return null
  const byteOrder = buffer.toString('latin1', start, start + 2)
  const little = byteOrder === 'II'
  if (!little && byteOrder !== 'MM') return null
  if (readUInt16(buffer, start + 2, little) !== 42) return null

  const tags = new Map()
  const ifdOffset = readUInt32(buffer, start + 4, little)
  readIfd(buffer, start, ifdOffset, little, end, tags)

  // The shooting parameters live in the Exif sub-IFD.
  const exifPointer = tags.get(EXIF_EXIF_IFD)
  if (exifPointer) {
    const subOffset = readUInt32(buffer, exifPointer.at, little)
    readIfd(buffer, start, subOffset, little, end, tags)
  }

  return { tags, little }
}

function readIfd(buffer, start, ifdOffset, little, end, tags) {
  const base = start + ifdOffset
  if (base + 2 > buffer.length || base + 2 > end) return
  const count = readUInt16(buffer, base, little)
  const limit = Math.min(count, 256) // a corrupt file must not spin the main thread

  for (let index = 0; index < limit; index += 1) {
    const entry = base + 2 + index * 12
    if (entry + 12 > buffer.length || entry + 12 > end) return

    const tag = readUInt16(buffer, entry, little)
    const type = readUInt16(buffer, entry + 2, little)
    const valueCount = readUInt32(buffer, entry + 4, little)
    const unit = TIFF_TYPE_SIZES[type]
    if (!unit) continue

    const total = unit * valueCount
    if (!total || total > 4096) continue

    const dataAt = total <= 4 ? entry + 8 : start + readUInt32(buffer, entry + 8, little)
    if (dataAt + total > buffer.length || dataAt + total > end) continue
    tags.set(tag, { type, count: valueCount, at: dataAt })
  }
}

function readTagAscii(buffer, entry) {
  if (!entry) return null
  const text = buffer
    .toString('latin1', entry.at, entry.at + entry.count)
    .replace(/\0[\s\S]*$/, '')
    .trim()
  return text || null
}

function readTagNumber(buffer, entry, little) {
  if (!entry) return null
  if (entry.type === 1) return buffer[entry.at]
  if (entry.type === 3) return readUInt16(buffer, entry.at, little)
  if (entry.type === 4) return readUInt32(buffer, entry.at, little)
  return null
}

function readTagRational(buffer, entry, little) {
  if (!entry || entry.type !== 5 || entry.at + 8 > buffer.length) return null
  const numerator = readUInt32(buffer, entry.at, little)
  const denominator = readUInt32(buffer, entry.at + 4, little)
  if (!denominator) return null
  return numerator / denominator
}

function buildExif(tags, buffer, little) {
  const make = readTagAscii(buffer, tags.get(EXIF_TAGS.make))
  const model = readTagAscii(buffer, tags.get(EXIF_TAGS.model))

  let camera = [make, model].filter(Boolean).join(' ')
  // "Canon Canon EOS R5" is a common EXIF artefact; avoid repeating the maker.
  if (make && model && model.toLowerCase().startsWith(make.toLowerCase())) camera = model
  if (!camera) camera = null

  const iso = readTagNumber(buffer, tags.get(EXIF_TAGS.iso), little)
  const fNumber = readTagRational(buffer, tags.get(EXIF_TAGS.fNumber), little)
  const exposure = readTagRational(buffer, tags.get(EXIF_TAGS.exposureTime), little)
  const focal = readTagRational(buffer, tags.get(EXIF_TAGS.focalLength), little)
  const orientation = readTagNumber(buffer, tags.get(EXIF_TAGS.orientation), little)
  const takenRaw =
    readTagAscii(buffer, tags.get(EXIF_TAGS.dateTimeOriginal)) ?? readTagAscii(buffer, tags.get(EXIF_TAGS.dateTime))

  const exif = {
    camera,
    make: make ?? null,
    model: model ?? null,
    orientation: orientation ?? null,
    takenAt: takenRaw ? takenRaw.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3') : null,
    iso: Number.isFinite(iso) ? iso : null,
    fNumber: fNumber ? `f/${Math.round(fNumber * 10) / 10}` : null,
    exposureTime: exposure
      ? exposure < 1
        ? `1/${Math.round(1 / exposure)}s`
        : `${Math.round(exposure * 10) / 10}s`
      : null,
    focalLength: focal ? `${Math.round(focal)}mm` : null,
  }

  const hasContent = Object.values(exif).some((value) => value !== null)
  return hasContent ? exif : null
}

/** One-line summary: size, format, then whatever EXIF provides. */
function buildSummary(info) {
  const parts = []
  if (info.width && info.height) parts.push(`${info.width} × ${info.height}`)
  if (info.format) parts.push(String(info.format).toUpperCase())

  const exif = info.exif
  if (exif) {
    if (exif.fNumber) parts.push(exif.fNumber)
    if (exif.exposureTime) parts.push(exif.exposureTime)
    if (exif.iso) parts.push(`ISO ${exif.iso}`)
    if (exif.focalLength) parts.push(exif.focalLength)
    if (exif.camera) parts.push(exif.camera)
  }

  return parts.join(' · ')
}


/**
 * 缩略图的原始字节（给自定义协议用）。
 *
 * IPC 那条路返回 dataUrl 字符串：base64 比原始字节大 33%，还要整份序列化过去。
 * 协议只需要字节，所以这里把同一份缓存解出 Buffer —— 命中 LRU 时只是一次
 * base64 decode（几微秒），比跨进程搬字符串便宜得多。
 */
async function thumbnailBuffer(target, maxSize = DEFAULT_SIZE) {
  const result = await thumbnail(target, maxSize)
  if (!result.ok || !result.dataUrl) {
    return { ok: false, reason: result.reason, error: result.error }
  }
  const comma = result.dataUrl.indexOf(',')
  const base64 = comma >= 0 ? result.dataUrl.slice(comma + 1) : ''
  const mimeMatch = /^data:([^;,]+)/.exec(result.dataUrl)
  return {
    ok: true,
    data: Buffer.from(base64, 'base64'),
    mime: mimeMatch?.[1] ?? 'application/octet-stream',
    width: result.width,
    height: result.height,
  }
}
module.exports = {
  thumbnail,
  thumbnailBuffer,
  imageMetadata,
  isImagePath,
  cacheStats,
  clearCache,
  MAX_FILE_BYTES,
}
