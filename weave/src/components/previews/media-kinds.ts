/**
 * Which files the extra previewers handle.
 *
 * The lists mirror `electron/preview-extra.cjs` exactly. They are intentionally
 * broad: containers the backend refuses (7z, rar, avi, …) still map to a kind, so
 * the card can say "需要插件" and offer the system-open button instead of falling
 * back to the generic "这类文件原型不预览" box.
 *
 * Office documents are containers too: `.docx` / `.xlsx` are ZIP + XML and are
 * read by `electron/office-preview.cjs`; `.pptx` and the legacy binary formats
 * map to the same kind so their card can explain that they are not read here.
 */

export type MediaKind = 'pdf' | 'archive' | 'video' | 'office'

const PDF_PATTERN = /\.pdf$/i

const ARCHIVE_PATTERN =
  /\.(zip|jar|epub|cbz|apk|vsix|whl|xpi|ipa|7z|rar|tar|gz|tgz|bz2|tbz|xz|txz|zst|lzh|lha|cab|iso|dmg)$/i

const VIDEO_PATTERN =
  /\.(mp4|m4v|mov|qt|3gp|3g2|f4v|webm|mkv|mka|mks|avi|wmv|flv|mpg|mpeg|m2ts|mts|ts|vob|ogv|rm|rmvb|asf|divx|mxf)$/i

const OFFICE_PATTERN =
  /\.(docx|xlsx|pptx|pptm|ppsx|ppsm|docm|xlsm|dotx|xltx|doc|xls)$/i

export function mediaKindFor(name: string): MediaKind | null {
  if (PDF_PATTERN.test(name)) return 'pdf'
  if (OFFICE_PATTERN.test(name)) return 'office'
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

/** Office formats this version actually renders. */
export function officeRenderKind(name: string): 'docx' | 'xlsx' | null {
  if (/\.docx$/i.test(name)) return 'docx'
  if (/\.xlsx$/i.test(name)) return 'xlsx'
  return null
}

/** Label for an Office extension (`docx` → `DOCX`). */
export function officeFormatLabel(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name)
  return match ? match[1].toUpperCase() : 'OFFICE'
}
