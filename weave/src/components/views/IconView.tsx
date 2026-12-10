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

import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactElement, ReactNode } from 'react'
import type { FileEntry } from '../../core/types'
import {
  gitCodeLabel,
  gitCodeFor,
  thumbUrl,
  type GitCode,
  type GitStatusIndex,
} from '../../core/fs-bridge'
import { VIRTUALIZE_ABOVE, revealItem, useVirtualGrid } from './useVirtualGrid'

/* ------------------------------------------------------------------ *
 * 公共 props
 * ------------------------------------------------------------------ */

/**
 * 四个非详细视图共用的 props，由 FileList 原样透传。
 *
 * `gitIndex` 是"绝对路径 → Git 状态码"的索引（null 表示这里不是 Git 仓库 / 没有
 * git）。视图只负责画色标，判定与查询都在 core/fs-bridge 里，视图之间因此没有
 * 依赖，也不需要自己去读 store。
 */
export interface EntryViewProps {
  entries: FileEntry[]
  selected: string[]
  onSelect(path: string, additive: boolean): void
  onOpen(path: string): void
  onContextMenu?(path: string, x: number, y: number): void
  gitIndex?: GitStatusIndex | null
}

/**
 * 一行的 Git 状态色标。
 *
 * 色标本身不是全部信息：`title` 与 `aria-label` 带上中文状态，鼠标悬停和读屏都
 * 能拿到"修改/新增/未跟踪/冲突"。没有状态时什么都不渲染（不占位、不留空圆点）。
 */
export function GitDot({ code }: { code?: GitCode | null }) {
  if (!code) return null
  const modifier = code === '?' ? 'Q' : code
  const label = gitCodeLabel(code)
  return (
    <span
      className={`git-dot git-dot--${modifier}`}
      data-testid="row-git"
      data-git-status={code}
      title={label ? `Git：${label}` : 'Git 状态'}
      aria-label={label ? `Git ${label}` : 'Git 状态'}
    />
  )
}

/** 便捷版：给一个条目路径，查索引并画色标。 */
export function GitDotFor({
  index,
  path,
}: {
  index?: GitStatusIndex | null
  path: string
}) {
  return <GitDot code={gitCodeFor(index ?? null, path)} />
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

/** 可以当纯文本读取的扩展名：内容视图取前两行摘要用，不猜二进制文件。 */
const TEXT_RE =
  /\.(txt|text|log|md|markdown|mdx|rst|csv|tsv|json|jsonl|ndjson|ya?ml|toml|ini|conf|cfg|xml|html?|css|scss|less|jsx?|tsx?|mjs|cjs|py|rs|go|java|c|cc|cpp|cxx|h|hpp|cs|rb|php|swift|kt|lua|sh|bash|zsh|ps1|bat|cmd|sql|vue|svelte|astro)$/i

/**
 * 文本条目：内容视图会对它读取前几行做摘要。
 *
 * 只认扩展名，不读文件头猜内容——猜错会把二进制当文本渲染，比不显示更糟。
 */
export function isTextEntry(entry: FileEntry): boolean {
  if (entry.type !== 'file' || entry.url) return false
  if (isImageEntry(entry) || isVideoEntry(entry)) return false
  return TEXT_RE.test(entry.name)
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
/* 每种类型一个颜色。
 *
 * 原来这里对**所有非文件夹**都返回同一个 --wg-text-muted，于是整屏文件是同一片灰：
 * 形状虽然不同，但 14px 的同色线条读起来没有区别，用户扫不出"这屏里哪些是图片、
 * 哪些是代码"。真实文件管理器的层次感来自颜色，不是来自把 emoji 换个字。
 *
 * 配色原则：
 *   - 文件夹用主题强调色（最常点，要最跳）
 *   - 视觉类（图片/视频/音频）用暖亮色，和"要看内容"对应
 *   - 逻辑类（代码/数据）用冷色
 *   - 普通文档和未知类型保持中性，不抢注意力 */
const GLYPH_TONE: Record<GlyphKind, string> = {
  directory: 'var(--wg-accent)',
  image: '#e8a33d',
  video: '#b07cf0',
  audio: '#3fb6a8',
  markdown: '#7aa2f7',
  code: '#68c2b4',
  data: '#5fa860',
  archive: '#c98a5e',
  web: '#4fa8d8',
  file: 'var(--wg-text-muted)',
}

/* 少数字类型在 glyphKind 里都归到 'file'（没有专属形状），但颜色上仍值得区分：
 * 可执行文件带风险意味，字体文件几乎不会被双击打开。 */
const EXTRA_TONE: Array<[RegExp, string]> = [
  [/\.(exe|msi|dll|so|dylib|bat|cmd|ps1)$/i, '#c9707f'],
  [/\.(woff2?|ttf|otf|eot)$/i, '#8b93a8'],
]

export function glyphColor(entry: FileEntry): string {
  if (entry.type !== 'directory') {
    for (const [pattern, color] of EXTRA_TONE) if (pattern.test(entry.name)) return color
  }
  return GLYPH_TONE[glyphKind(entry)] ?? 'var(--wg-text-muted)'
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
 * 真实缩略图
 *
 * 三个约束决定了这里的形状：
 *   1. 不阻塞渲染 —— 缩略图由主进程异步生成；组件先画占位块，拿到 dataUrl 后
 *      盖一张绝对定位的 <img>。图片不参与布局，所以网格不会跳动。
 *   2. 不重复请求 —— 模块级 Map 按 (path, mtime, maxSize) 缓存 dataUrl；切换
 *      视图或组件重挂后立刻命中，不会「先空一下再出现」。
 *   3. 不一次生成几千张 —— 每块用 IntersectionObserver 观察自己，进入视口附近
 *      才排队；共享队列把读取并发压在 4，避免主进程被解码任务淹没。
 *
 * 缓存放在模块作用域而不是组件里：视图切换会重挂组件（FileList 按路径做 key），
 * 组件内缓存会跟着丢掉，用户会看到整墙缩略图重新加载。
 * ------------------------------------------------------------------ */

/** 同时在跑的后台读取任务数（缩略图 + 内容视图摘要共用）。 */
const READ_CONCURRENCY = 4
/** dataUrl 内存缓存条数；主进程另有 500 条 LRU，这里是渲染侧的快速命中层。 */
const THUMB_MEMORY_MAX = 300

/** key = path|mtime|maxSize → dataUrl。mtime 变了 key 就变，旧缩略图自动失效。 */
const thumbMemory = new Map<string, string>()
/** 生成失败的 key 不再重试，否则坏文件每帧都会被请求一次。 */
const thumbUnavailable = new Set<string>()

interface ReadJob {
  run: () => Promise<void>
}

const readQueue: ReadJob[] = []
let runningReads = 0

function pumpReads() {
  while (runningReads < READ_CONCURRENCY && readQueue.length > 0) {
    const job = readQueue.shift()
    if (!job) return
    runningReads += 1
    void job
      .run()
      .catch(() => {
        /* 任务自己消化失败，队列必须继续走 */
      })
      .finally(() => {
        runningReads -= 1
        pumpReads()
      })
  }
}

/**
 * 把一次读盘任务排进共享并发队列。
 *
 * @returns 取消函数：只对还没开始的任务有效，已开始的由调用方的 cancelled 标记兜住。
 */
export function enqueueRead(run: () => Promise<void>, front = false): () => void {
  let cancelled = false
  const job: ReadJob = {
    run: async () => {
      if (cancelled) return
      await run()
    },
  }
  if (front) readQueue.unshift(job)
  else readQueue.push(job)
  pumpReads()

  return () => {
    cancelled = true
    const index = readQueue.indexOf(job)
    if (index >= 0) readQueue.splice(index, 1)
  }
}

function thumbKey(entry: FileEntry, maxSize: number): string {
  return `${entry.path}|${entry.modified ?? 0}|${maxSize}`
}

function rememberThumb(key: string, dataUrl: string) {
  thumbMemory.delete(key)
  thumbMemory.set(key, dataUrl)
  while (thumbMemory.size > THUMB_MEMORY_MAX) {
    const oldest = thumbMemory.keys().next().value
    if (oldest === undefined) break
    thumbMemory.delete(oldest)
  }
}

export interface ThumbnailProps {
  entry: FileEntry
  /** 请求的缩略图长边像素：图标网格小、照片墙大。 */
  maxSize?: number
  /** 缩略图未就绪时显示的内容（文件图标或色块标签）。 */
  placeholder?: ReactNode
  /** 外框尺寸；占位块与缩略图共用这个盒子，因此加载完成不改变布局。 */
  style?: CSSProperties
  /** cover 填满卡片（照片墙），contain 完整显示（图标网格）。 */
  fit?: 'cover' | 'contain'
  radius?: string | number
}

/**
 * 一个条目的缩略图盒子。
 *
 * 非图片只渲染占位内容（保持原来的图标/色块），不会发起任何请求；图片则在
 * 占位块之上淡入真实缩略图。`data-thumb` 暴露状态（none / queued / ready），
 * 方便验收脚本和样式钩子使用。
 */
export function Thumbnail({
  entry,
  maxSize = 160,
  placeholder,
  style,
  fit = 'cover',
  radius = 'var(--wg-radius-sm)',
}: ThumbnailProps) {
  const image = isImageEntry(entry)
  const [dataUrl, setDataUrl] = useState<string | null>(() =>
    image ? thumbMemory.get(thumbKey(entry, maxSize)) ?? null : null,
  )
  const hostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!image) {
      setDataUrl(null)
      return
    }

    const key = thumbKey(entry, maxSize)
    const cached = thumbMemory.get(key)
    if (cached) {
      setDataUrl(cached)
      return
    }
    setDataUrl(null)
    if (thumbUnavailable.has(key)) return

    let cancelled = false
    let stop: (() => void) | null = null

    const start = () => {
      // 缩略图现在是协议地址，同步就能算出来：不需要 IPC、不需要排队 ——
      // Chromium 自己控制并发、解码和缓存。IntersectionObserver 仍然保留，
      // 避免一次性给 5000 张照片发 5000 个请求。
      //
      // 失败（不是图片/太大/解码不了）由 <img> 的 onError 落到占位块。
      void stop
      if (cancelled) return
      const url = thumbUrl(entry.path, entry.modified ?? 0, maxSize)
      rememberThumb(key, url)
      setDataUrl(url)
    }

    const host = hostRef.current
    if (!host || typeof IntersectionObserver === 'undefined') {
      start()
    } else {
      // 只请求快要进入视口的那几块：5000 张照片的目录不该生成 5000 张缩略图。
      const observer = new IntersectionObserver(
        (records) => {
          if (records.some((record) => record.isIntersecting)) {
            observer.disconnect()
            start()
          }
        },
        { rootMargin: '240px' },
      )
      observer.observe(host)
      stop = () => observer.disconnect()
    }

    return () => {
      cancelled = true
      stop?.()
    }
  }, [entry.path, entry.modified, image, maxSize])

  return (
    <div
      ref={hostRef}
      data-thumb={dataUrl ? 'ready' : image ? 'queued' : 'none'}
      style={{
        position: 'relative',
        display: 'grid',
        placeItems: 'center',
        overflow: 'hidden',
        borderRadius: radius,
        ...style,
      }}
    >
      {placeholder}
      {image && (
        <img
          src={dataUrl ?? undefined}
          alt=""
          onError={() => {
            // 主进程没有缩略图（不是图片 / 太大 / 解码失败）→ 退回占位块，
            // 并且记住别再问第二次。
            thumbUnavailable.add(thumbKey(entry, maxSize))
            setDataUrl(null)
          }}
          aria-hidden="true"
          draggable={false}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: fit,
            display: 'block',
            pointerEvents: 'none',
            // 切换的是透明度而不是有无：图片一直在同一个盒子里，加载完成只淡入。
            opacity: dataUrl ? 1 : 0,
            transition: 'opacity 140ms ease',
          }}
        />
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * 图标视图
 * ------------------------------------------------------------------ */

/** 窗口化参数：网格列宽 104px、行高 96px、卡片间距 6px。 */
const ICON_MIN_COLUMN_W = 104
const ICON_ROW_H = 96
const ICON_GAP = 6

const gridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(104px, 1fr))',
  gap: 6,
  padding: 14,
  alignContent: 'start',
}

/** 窗口化时的网格：列数由容器宽度给出，行高固定（含间距）。 */
function windowGridStyle(columns: number, top: number): CSSProperties {
  return {
    position: 'absolute',
    top,
    left: 0,
    right: 0,
    display: 'grid',
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
    columnGap: ICON_GAP,
    rowGap: ICON_GAP,
    gridAutoRows: ICON_ROW_H - ICON_GAP,
    padding: '0 14px',
    boxSizing: 'border-box',
    alignContent: 'start',
  }
}

/**
 * 图标视图：大图标网格，适合图片与设计稿目录。
 *
 * 目录超过 200 项时只渲染可见行 ± overscan（useVirtualGrid）：5000 个文件不再是
 * 5000 个 DOM 节点。小目录保持原来的全量渲染，字符级行为不变。
 */
export default function IconView(props: EntryViewProps) {
  const { entries, selected, onSelect, onOpen, onContextMenu } = props
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const [hovered, setHovered] = useState<string | null>(null)

  const virtual = entries.length > VIRTUALIZE_ABOVE
  const grid = useVirtualGrid({
    count: entries.length,
    minColumnWidth: ICON_MIN_COLUMN_W,
    rowHeight: ICON_ROW_H,
  })
  const anchor = selected.length ? selected[selected.length - 1] : null

  // 键盘导航会把选中项移出已渲染的窗口：容器直接滚到位，窗口随之重算。
  useEffect(() => {
    if (!virtual || !anchor) return
    const index = entries.findIndex((entry) => entry.path === anchor)
    if (index < 0) return
    revealItem(grid.containerRef.current, index, grid.columns, ICON_ROW_H)
  }, [virtual, anchor, grid.columns, entries])

  if (entries.length === 0) {
    return <EmptyState title="（空目录）" hint="拖入文件或网址，即可保存到这个文件夹" />
  }

  const renderEntry = (entry: FileEntry) => {
    const isSelected = selectedSet.has(entry.path)
    const isHovered = hovered === entry.path
    return (
      <div
        key={entry.path}
        data-file-path={entry.path}
        data-path={entry.path}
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
          // 窗口化时行高固定，卡片必须自己裁掉溢出，否则会压到下一行。
          ...(virtual
            ? { boxSizing: 'border-box' as const, height: '100%', padding: '5px 8px 3px', overflow: 'hidden' }
            : null),
        }}
      >
        <Thumbnail
          entry={entry}
          maxSize={96}
          fit="cover"
          radius="var(--wg-radius-sm)"
          style={{ width: 44, height: 44 }}
          placeholder={
            <span style={{ color: isSelected ? 'var(--wg-accent)' : 'var(--wg-text-muted)' }}>
              <FileGlyph entry={entry} size={40} />
            </span>
          }
        />
        <div style={{ wordBreak: 'break-all', maxHeight: '2.8em', overflow: 'hidden' }}>
          {entry.name}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={grid.containerRef}
      data-view="icons"
      style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto' }}
    >
      {virtual ? (
        <div
          style={grid.style}
          data-virtual="icons"
          data-columns={grid.columns}
          data-row-start={grid.rows.start}
          data-row-end={grid.rows.end}
        >
          <div style={windowGridStyle(grid.columns, grid.rows.start * ICON_ROW_H)}>
            {entries
              .slice(
                grid.rows.start * grid.columns,
                Math.min(entries.length, grid.rows.end * grid.columns),
              )
              .map(renderEntry)}
          </div>
        </div>
      ) : (
        <div style={gridStyle}>{entries.map(renderEntry)}</div>
      )}
    </div>
  )
}
