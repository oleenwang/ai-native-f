// Minimal .tgz (gzip + ustar) extractor.
//
// The system `tar` binary cannot be spawned from the sandboxed workspace
// (EPERM), so extraction is done in pure Node: zlib gunzip + a small ustar
// reader. That keeps the installer dependency-free and spawn-free.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const BLOCK = 512

function readString(block, offset, length) {
  const raw = block.subarray(offset, offset + length)
  const end = raw.indexOf(0)
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8')
}

function readOctal(block, offset, length) {
  const text = readString(block, offset, length).trim()
  if (!text) return 0
  const value = parseInt(text, 8)
  return Number.isFinite(value) ? value : 0
}

/** Parse a gzip buffer into a list of tar entries. */
export function readTarball(gzipped) {
  const tar = zlib.gunzipSync(gzipped)
  const entries = []
  let offset = 0

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK)
    // Two consecutive zero blocks mark the end of the archive.
    if (header.every((b) => b === 0)) break

    const name = readString(header, 0, 100)
    const size = readOctal(header, 124, 12)
    const typeFlag = String.fromCharCode(header[156] || 0x30)
    const prefix = readString(header, 345, 155)

    const fullName = prefix ? `${prefix}/${name}` : name
    const dataStart = offset + BLOCK
    const dataEnd = dataStart + size

    if (typeFlag === '0' || typeFlag === '\0') {
      entries.push({ path: fullName, type: 'file', data: tar.subarray(dataStart, dataEnd) })
    } else if (typeFlag === '5') {
      entries.push({ path: fullName, type: 'dir' })
    } else if (typeFlag === '2') {
      // symlink: target is the linkname field
      const link = readString(header, 157, 100)
      entries.push({ path: fullName, type: 'symlink', link })
    }
    // other types (pax headers, hardlinks) are skipped

    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK
  }

  return entries
}

/**
 * Extract a gzip tarball into `dest`, stripping `strip` leading path segments.
 */
export function extractTarball(gzipped, dest, strip = 1) {
  const entries = readTarball(gzipped)
  let files = 0

  for (const entry of entries) {
    const parts = entry.path.split('/').filter(Boolean)
    if (parts.length <= strip) continue
    const rel = parts.slice(strip).join('/')
    if (!rel) continue

    const target = path.join(dest, rel)
    // Refuse to write outside the destination.
    const normalized = path.resolve(target)
    if (!normalized.startsWith(path.resolve(dest) + path.sep) && normalized !== path.resolve(dest)) {
      continue
    }

    if (entry.type === 'dir') {
      fs.mkdirSync(target, { recursive: true })
    } else if (entry.type === 'file') {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, entry.data)
      files++
    } else if (entry.type === 'symlink') {
      // npm packages rarely need symlinks; skip them rather than risk loops.
      continue
    }
  }

  return { files, entries: entries.length }
}
