/**
 * Which files the extra previewers handle.
 *
 * The lists mirror `electron/preview-extra.cjs` exactly. They are intentionally
 * broad: containers the backend refuses (7z, rar, avi, …) still map to a kind, so
 * the card can say "需要插件" and offer the system-open button instead of falling
 * back to the generic "这类文件原型不预览" box.
 */

export type MediaKind = 'pdf' | 'archive' | 'video'

const PDF_PATTERN = /\.pdf$/i

const ARCHIVE_PATTERN =
  /\.(zip|jar|epub|cbz|apk|vsix|whl|xpi|ipa|7z|rar|tar|gz|tgz|bz2|tbz|xz|txz|zst|lzh|lha|cab|iso|dmg)$/i

const VIDEO_PATTERN =
  /\.(mp4|m4v|mov|qt|3gp|3g2|f4v|webm|mkv|mka|mks|avi|wmv|flv|mpg|mpeg|m2ts|mts|ts|vob|ogv|rm|rmvb|asf|divx|mxf)$/i

export function mediaKindFor(name: string): MediaKind | null {
  if (PDF_PATTERN.test(name)) return 'pdf'
  if (ARCHIVE_PATTERN.test(name)) return 'archive'
  if (VIDEO_PATTERN.test(name)) return 'video'
  return null
}

/** Human label for a container the backend reported (`zip`, `mp4`, …). */
export function formatLabel(format?: string | null): string {
  if (!format) return ''
  const upper = format.toUpperCase()
  return upper === 'PDF' ? '' : upper
}
