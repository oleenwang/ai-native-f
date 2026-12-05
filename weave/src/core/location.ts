/**
 * Unified location resolution.
 *
 * One input field accepts both a file path and a web URL. The rules below
 * decide which one the user meant. Order matters: explicit schemes and drive
 * letters win before the bare-hostname heuristic, so `c:/notes` stays a path
 * and `example.com` becomes a web location.
 */

import type { Location } from './types'

const WINDOWS_PATH = /^[a-zA-Z]:[\\/]/
const UNC_PATH = /^\\\\/
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/
const HTTP_URL = /^https?:\/\//i
const BARE_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d+)?(\/.*)?$/i

export function looksLikeUrl(input: string): boolean {
  const text = input.trim()
  if (!text) return false
  if (HTTP_URL.test(text)) return true
  if (WINDOWS_PATH.test(text) || UNC_PATH.test(text)) return false
  if (text.startsWith('/') || text.startsWith('~')) return false
  // A bare hostname with no spaces reads as a URL.
  return BARE_HOST.test(text)
}

export function normalizeUrl(input: string): string {
  const text = input.trim()
  if (!text) return ''
  if (HTTP_URL.test(text)) return text
  if (SCHEME.test(text)) return text
  return `https://${text}`
}

export function toUrl(url: string): string {
  try {
    return new URL(normalizeUrl(url)).toString()
  } catch {
    return normalizeUrl(url)
  }
}

/** Split a URL into breadcrumb segments: host first, then path segments. */
export function urlSegments(url: string): { label: string; url: string }[] {
  let parsed: URL
  try {
    parsed = new URL(toUrl(url))
  } catch {
    return []
  }
  const segments: { label: string; url: string }[] = [
    { label: parsed.host, url: `${parsed.protocol}//${parsed.host}` },
  ]
  const pathParts = parsed.pathname.split('/').filter(Boolean)
  let acc = `${parsed.protocol}//${parsed.host}`
  for (const part of pathParts) {
    acc += `/${part}`
    segments.push({ label: part, url: acc })
  }
  return segments
}

/** Split a filesystem path into breadcrumb segments. */
export function pathSegments(path: string): { label: string; path: string }[] {
  const normalized = path.replace(/\\/g, '/')
  const isAbsolute = normalized.startsWith('/')
  const parts = normalized.split('/').filter(Boolean)
  const segments: { label: string; path: string }[] = []
  let acc = isAbsolute ? '' : ''
  for (const part of parts) {
    acc += (acc ? '/' : isAbsolute ? '/' : '') + part
    segments.push({ label: part, path: acc })
  }
  return segments
}

export function parentPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  if (index <= 0) return '/'
  if (index === 2 && normalized[1] === ':') return normalized.slice(0, 3)
  return normalized.slice(0, index)
}

export function basename(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return index === -1 ? path : normalized.slice(index + 1)
}

export function joinPath(base: string, name: string): string {
  const separator = base.includes('\\') ? '\\' : '/'
  const trimmed = base.endsWith(separator) ? base.slice(0, -1) : base
  return `${trimmed}${separator}${name}`
}

/**
 * Resolve free text typed into the location bar into a Location.
 */
export function resolveLocation(input: string): Location {
  const text = input.trim()
  if (!text) return { kind: 'file', path: '/' }

  if (text.startsWith('~')) {
    return { kind: 'file', path: `C:/Users/${text.slice(1).replace(/^[/\\]+/, '')}` }
  }
  if (looksLikeUrl(text)) {
    return { kind: 'web', url: toUrl(text) }
  }
  return { kind: 'file', path: text.replace(/\//g, '\\') }
}

/** Human-readable one-line description used by the status bar. */
export function describeLocation(location: Location): string {
  return location.kind === 'web' ? location.url : location.path
}
