/**
 * IconView —— 图标视图（大图标网格）。
 *
 * 本文件同时承担「视图层图标系统」：文件图标（内联 SVG，stroke-width 1.3）、
 * 扩展名分类、大小/时间格式化、空目录占位，都被 ListView / ContentView /
 * WallView / FileList 复用。
 *
 * 为什么把这些工具放在视图文件里：task-21 只允许新建 5 个文件，单独开一个
 * icons.tsx 会多出第 6 个文件。放在这里能保持依赖方向单一：
 *
 *     FileList  ──▶  views/IconView  ◀──  views/ListView | ContentView | WallView
 *
 * 也就是视图之间不互相依赖，没有循环引用。视图组件不读 store，所有数据走 props。
 */

import { useMemo, useState } from 'react'
import type { CSSProperties, ReactElement } from 'react'
import type { FileEntry } from '../../core/types'

/* ------------------------------------------------------------------ *
 * 公共 props
 * ------------------------------------------------------------------ */

/** 四个非详细视图共用的 props，由 FileList 原样透传。 */
export interface EntryViewProps {
  entries: FileEntry[]
  selected: string[]
  onSelect(path: string, additive: boolean): void
  onOpen(path: string): void
  onContextMenu?(path: string, x: number, y: number): void
}

/* ------------------------------------------------------------------ *
 * 格式化
 * ------------------------------------------------------------------ */

/** 人类可读的文件大小；目录/未知大小返回空串。 */
export function formatSize(bytes?: number): string {
  if (bytes === undefined || bytes === null) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

/** `2026-12-05 20:31`；没有修改时间返回空串。 */
export function formatTime(ms?: number): string {
  if (!ms) return ''
  const date = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/* ------------------------------------------------------------------ *
 * 扩展名 → 图标分类
 * ------------------------------------------------------------------ */

export type GlyphKind =
  | 'directory'
  | 'image'
  | 'video'
  | 'audio'
  | 'markdown'
  | 'code'
  | 'data'
  | 'archive'
  | 'web'
  | 'file'

const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp|heic|heif|tiff?|svg)$/i
const VIDEO_RE = /\.(mp4|mov|m4v|webm|mkv|avi|wmv|flv)$/i
const AUDIO_RE = /\.(mp3|wav|flac|ogg|oga|m4a|aac|wma)$/i
const MARKDOWN_RE = /\.(md|markdown|mdx|rst)$/i
const CODE_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|css|scss|sass|less|html?|py|rs|go|java|c|cc|cpp|cxx|h|hpp|cs|rb|php|swift|kt|kts|lua|sh|bash|zsh|ps1|bat|cmd|sql|vue|svelte|astro|xml|ini|conf|toml|lock)$/i
const DATA_RE = /\.(csv|tsv|xlsx?|numbers|ods|parquet|json|jsonl|ndjson|yaml?|yml)$/i
const ARCHIVE_RE = /\.(zip|7z|rar|tar|gz|tgz|bz2|xz|zst|iso)$/i
const WEB_RE = /\.(url|webloc)$/i

/** 图片文件（照片墙/图标视图用来决定是否配色块占位）。 */
export function isImageEntry(entry: FileEntry): boolean {
  return entry.type !== 'directory' && IMAGE_RE.test(entry.name)
}

/** 视频文件（照片墙同样按「可视媒体」处理）。 */
export function isVideoEntry(entry: FileEntry): boolean {
  return entry.type !== 'directory' && VIDEO_RE.test(entry.name)
}

/** 按类型 + 扩展名决定用哪个图标。 */
export function glyphKind(entry: FileEntry): GlyphKind {
  if (entry.type === 'directory') return 'directory'
  if (entry.url || WEB_RE.test(entry.name)) return 'web'
  if (IMAGE_RE.test(entry.name)) return 'image'
  if (VIDEO_RE.test(entry.name)) return 'video'
  if (AUDIO_RE.test(entry.name)) return 'audio'
  if (MARKDOWN_RE.test(entry.name)) return 'markdown'
  if (DATA_RE.test(entry.name)) return 'data'
  if (ARCHIVE_RE.test(entry.name)) return 'archive'
  if (CODE_RE.test(entry.name)) return 'code'
  return 'file'
}

/** 中文类型标签，供内容视图的元信息行使用。 */
export function entryKindLabel(entry: FileEntry): string {
  switch (glyphKind(entry)) {
    case 'directory':
      return '文件夹'
    case 'image':
      return '图片'
    case 'video':
      return '视频'
    case 'audio':
      return '音频'
    case 'markdown':
      return 'Markdown 文档'
    case 'code':
      return '源代码'
    case 'data':
      return '数据文件'
    case 'archive':
      return '压缩包'
    case 'web':
      return '网页'
    default:
      return '文件'
  }
}

/** 图标色调：目录用强调色，其余用次级文字色。 */
export function glyphColor(entry: FileEntry): string {
  return entry.type === 'directory' ? 'var(--wg-accent)' : 'var(--wg-text-muted)'
}

/* ------------------------------------------------------------------ *
 * 图标（内联 SVG，与 Pane / mockup 的 16×16 stroke 风格一致）
 * ------------------------------------------------------------------ */

const GLYPH_PATHS: Record<GlyphKind, ReactElement> = {
  directory: (
    <>
      <path d="M2 5.5h12v7a1 1 0 01-1 1H3a1 1 0 01-1-1v-7z" />
      <path d="M2 5.5l1.6-2.2h3.2l1.2 1.4h4.4" />
    </>
  ),
  image: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <circle cx="5.5" cy="6.5" r="1.2" />
      <path d="M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3" />
    </>
  ),
  video: (
    <>
      <rect x="2" y="3.5" width="9" height="9" rx="1.5" />
      <path d="M11 7l3-2v6l-3-2z" />
    </>
  ),
  audio: (
    <>
      <path d="M6 11V5l6-2v6" />
      <circle cx="4.5" cy="11.5" r="1.5" />
      <circle cx="10.5" cy="9.5" r="1.5" />
    </>
  ),
  markdown: (
    <>
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3" />
      <path d="M6 8h4M6 10.5h4M6 13h2.5" />
    </>
  ),
  code: <path d="M6 4L2.5 8 6 12M10 4l3.5 4L10 12" />,
  data: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M2 6.5h12M6.5 3v10M11 6.5v6.5" />
    </>
  ),
  archive: (
    <>
      <rect x="3" y="2" width="10" height="12" rx="1.2" />
      <path d="M8 2v3M6.5 5.5h3M8 6.5v2M6.5 8.5h3M8 9v2" />
    </>
  ),
  web: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M2 8h12" />
      <path d="M8 2c1.8 2 1.8 10 0 12M8 2c-1.8 2-1.8 10 0 12" />
    </>
  ),
  file: <path d="M4 2h5l3 3v9H4z" />,
}

/** 一个条目的文件图标；尺寸由调用方按视图决定。 */
export function FileGlyph({ entry, size = 16 }: { entry: FileEntry; size?: number }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={{ flexShrink: 0, display: 'block' }}
    >
      {GLYPH_PATHS[glyphKind(entry)]}
    </svg>
  )
}

/* ------------------------------------------------------------------ *
 * 空目录占位
 * ------------------------------------------------------------------ */

/** 空目录占位提示；四个视图与详细视图共用。 */
export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div
      role="status"
      style={{
        flex: '1 1 auto',
        minHeight: 140,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        padding: 24,
        textAlign: 'center',
        color: 'var(--wg-text-faint)',
        userSelect: 'none',
      }}
    >
      <span style={{ color: 'var(--wg-border-strong)' }}>
        <svg
          viewBox="0 0 16 16"
          width={34}
          height={34}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.3}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {GLYPH_PATHS.directory}
        </svg>
      </span>
      <div style={{ fontSize: 12.5 }}>{title}</div>
      {hint && <div style={{ fontSize: 11.5 }}>{hint}</div>}
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * 图标视图
 * ------------------------------------------------------------------ */

const gridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(104px, 1fr))',
  gap: 6,
  padding: 14,
  alignContent: 'start',
}

/**
 * 图标视图：大图标网格，适合图片与设计稿目录。
 *
 * TODO(接线)：当前一次性渲染全部条目（沿用 mockup 的做法）；目录超过约
 * 500 项时应改为窗口化渲染（参考 FileList 里详细视图的 ROW_H/OVERSCAN 思路）。
 */
export default function IconView(props: EntryViewProps) {
  const { entries, selected, onSelect, onOpen, onContextMenu } = props
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const [hovered, setHovered] = useState<string | null>(null)

  if (entries.length === 0) {
    return <EmptyState title="（空目录）" hint="拖入文件或网址，即可保存到这个文件夹" />
  }

  return (
    <div style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto' }}>
      <div style={gridStyle}>
        {entries.map((entry) => {
          const isSelected = selectedSet.has(entry.path)
          const isHovered = hovered === entry.path
          return (
            <div
              key={entry.path}
              data-file-path={entry.path}
              role="option"
              aria-selected={isSelected}
              title={entry.path}
              onMouseEnter={() => setHovered(entry.path)}
              onMouseLeave={() => setHovered((current) => (current === entry.path ? null : current))}
              onClick={(event) => onSelect(entry.path, event.ctrlKey || event.metaKey)}
              onDoubleClick={() => onOpen(entry.path)}
              onContextMenu={(event) => {
                if (!onContextMenu) return
                event.preventDefault()
                onContextMenu(entry.path, event.clientX, event.clientY)
              }}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 8,
                padding: '14px 8px 10px',
                borderRadius: 'var(--wg-radius-md)',
                textAlign: 'center',
                fontSize: 11.5,
                lineHeight: 1.4,
                cursor: 'default',
                userSelect: 'none',
                color: isSelected ? 'var(--wg-text)' : 'var(--wg-text-muted)',
                background: isSelected
                  ? 'var(--wg-accent-soft)'
                  : isHovered
                    ? 'var(--wg-bg-hover)'
                    : 'transparent',
              }}
            >
              <span style={{ color: isSelected ? 'var(--wg-accent)' : 'var(--wg-text-muted)' }}>
                <FileGlyph entry={entry} size={40} />
              </span>
              <div style={{ wordBreak: 'break-all', maxHeight: '2.8em', overflow: 'hidden' }}>
                {entry.name}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
