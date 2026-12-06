import { useEffect, useMemo, useState } from 'react'
import { readMockFile, urlFromShortcut, type MockFileContent } from '../mock/content'
import { isElectron, readImageDataUrl, readTextFile } from '../core/fs-bridge'
import MediaPreview from './previews/MediaPreview'
import SlotHost from './SlotHost'
import { slotAccepts } from '../core/slots'
import { mediaKindFor, type MediaKind } from './previews/media-kinds'

/**
 * File preview.
 *
 * Dispatches on a content kind rather than on the extension, so adding a format
 * means adding a renderer.
 *
 * When a real `path` is supplied and the app runs in Electron, content comes
 * from disk instead of the mock table and the same renderers are reused.
 *
 * Four format families are not read into the page at all: PDF, archives, video
 * and Office documents. For those the main process returns metadata only (Office
 * additionally returns the parsed text/tables), so `MediaPreview` takes over and
 * the file is opened through the OS instead of being loaded as a document or a
 * media source (which the CSP forbids, and which would expose local paths).
 */

interface Props {
  name: string
  /** Absolute path. When present in Electron, the file is read from disk. */
  path?: string
  /** Rendered as the empty state when the file has no renderable content. */
  onOpenWeb?: (url: string) => void
  compact?: boolean
}

const TEXT_EXTENSIONS =
  /\.(md|markdown|txt|log|json|csv|tsv|js|mjs|cjs|ts|tsx|jsx|css|html|htm|xml|yml|yaml|ini|toml|sh|ps1|py|rs|go|java|c|h|cpp)$/i
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i

function kindFor(name: string): MockFileContent['kind'] {
  if (/\.(md|markdown)$/i.test(name)) return 'markdown'
  if (/\.(csv|tsv)$/i.test(name)) return 'csv'
  if (/\.json$/i.test(name)) return 'json'
  if (/\.(url|webloc)$/i.test(name)) return 'url'
  if (IMAGE_EXTENSIONS.test(name)) return 'image'
  if (TEXT_EXTENSIONS.test(name)) return 'code'
  return 'binary'
}

/**
 * 预览内容缓存。
 *
 * 预览卡每次悬停都会重新挂载，原来每次都要重新走一次 IPC + 读文件 ——
 * 在同一个目录里来回扫几个文件就明显卡。缓存按 path 存，30 秒过期，
 * 上限 200 条：目录内容变了最多显示 30 秒旧内容，而悬停是"扫一眼"的动作，
 * 这个代价远小于每次都读盘。
 */
const PREVIEW_CACHE_TTL = 30_000
const PREVIEW_CACHE_MAX = 200
const previewCache = new Map<string, { at: number; value: { loading: boolean; content?: MockFileContent; error?: string } }>()

function cacheGet(key: string) {
  const hit = previewCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > PREVIEW_CACHE_TTL) {
    previewCache.delete(key)
    return null
  }
  // 命中即刷新 LRU 顺序
  previewCache.delete(key)
  previewCache.set(key, hit)
  return hit.value
}

function cacheSet(key: string, value: { loading: boolean; content?: MockFileContent; error?: string }) {
  previewCache.delete(key)
  previewCache.set(key, { at: Date.now(), value })
  while (previewCache.size > PREVIEW_CACHE_MAX) {
    const oldest = previewCache.keys().next().value
    if (oldest === undefined) break
    previewCache.delete(oldest)
  }
}

export default function FilePreview({ name, path, onOpenWeb, compact = false }: Props) {
  const useDisk = Boolean(path) && isElectron()
  const mediaKind: MediaKind | null = useDisk && path ? mediaKindFor(name) : null
  const cacheKey = useDisk && path ? `${path}|${name}` : ''
  const [disk, setDisk] = useState<{ loading: boolean; content?: MockFileContent; error?: string }>(
    () => (cacheKey ? (cacheGet(cacheKey) ?? { loading: true }) : { loading: useDisk && mediaKind === null }),
  )

  useEffect(() => {
    if (!useDisk || !path) return

    // 命中缓存就秒开：悬停是"扫一眼"的动作，重复读盘是纯浪费。
    const cached = cacheKey ? cacheGet(cacheKey) : null
    if (cached) {
      setDisk(cached)
      return
    }

    // PDF / archives / video / Office are measured by the main process and
    // rendered by their own cards; nothing is read into this component.
    if (mediaKind) {
      setDisk({ loading: false, content: { kind: 'binary' } })
      return
    }

    let cancelled = false
    setDisk({ loading: true })

    /** 落地结果：既更新界面，也写进缓存（下次悬停秒开）。 */
    const commit = (next: { loading: boolean; content?: MockFileContent; error?: string }) => {
      if (cancelled) return
      setDisk(next)
      if (cacheKey) cacheSet(cacheKey, next)
    }
    const kind = kindFor(name)

    if (kind === 'binary') {
      commit({ loading: false, content: { kind: 'binary' } })
      return
    }

    if (kind === 'image') {
      void readImageDataUrl(path).then((result) => {
        if (cancelled) return
        if (result.ok && result.dataUrl) {
          commit({ loading: false, content: { kind: 'image', dataUrl: result.dataUrl } })
        } else {
          commit({ loading: false, error: result.error ?? '无法读取图片' })
        }
      })
      return () => {
        cancelled = true
      }
    }

    void readTextFile(path, 64 * 1024).then((result) => {
      if (cancelled) return
      if (result.ok) {
        commit({ loading: false, content: { kind, text: result.text ?? '' } })
      } else {
        commit({ loading: false, error: result.error ?? '无法读取文件' })
      }
    })
    return () => {
      cancelled = true
    }
  }, [mediaKind, name, path, useDisk])

  const mockContent = useMemo(() => readMockFile(name), [name])

  /* 插件接管预览。
   *
   * 借鉴 Pulse 的「预览增强包」：插件声明 accepts（比如 7z/epub/ipynb），
   * 宿主发现有贡献认领这个扩展名，就把预览交给它，而不是落到"不支持预览"。
   * 这是插件能真正扩展能力、而不只是往界面角落塞东西的关键。 */
  const extension = (name.includes('.') ? name.split('.').pop() ?? '' : '').toLowerCase()
  const pluginHandles = Boolean(extension) && slotAccepts('preview.override', extension)
  if (pluginHandles) {
    return (
      <SlotHost
        name="preview.override"
        slotProps={{ fileName: name, path, ext: extension, compact }}
      />
    )
  }

  if (useDisk) {
    if (mediaKind && path) {
      return <MediaPreview kind={mediaKind} path={path} compact={compact} />
    }
    if (disk.loading) return <div className="preview__empty">正在读取…</div>
    if (disk.error) return <div className="preview__empty">{disk.error}</div>
    return (
      <PreviewBody
        content={disk.content ?? { kind: 'binary' }}
        name={name}
        onOpenWeb={onOpenWeb}
        compact={compact}
      />
    )
  }

  return <PreviewBody content={mockContent} name={name} onOpenWeb={onOpenWeb} compact={compact} />
}

function PreviewBody({
  content,
  name,
  onOpenWeb,
  compact,
}: {
  content: MockFileContent
  name: string
  onOpenWeb?: (url: string) => void
  compact: boolean
}) {
  switch (content.kind) {
    case 'markdown':
      return <Markdown text={content.text ?? ''} compact={compact} />
    case 'csv':
      return <CsvTable text={content.text ?? ''} compact={compact} />
    case 'json':
      return <pre className="preview__code">{content.text}</pre>
    case 'code':
      return <pre className="preview__code">{content.text}</pre>
    case 'text':
      return <pre className="preview__text">{content.text}</pre>
    case 'image':
      return (
        <div className="preview__image">
          <img
            src={content.dataUrl ?? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content.imageSvg ?? '')}`}
            alt={name}
          />
        </div>
      )
    case 'url': {
      const url = urlFromShortcut(content.text ?? '') ?? ''
      return (
        <div className="preview__url">
          <div className="preview__url-host">{safeHost(url)}</div>
          <div className="preview__url-full">{url}</div>
          <button className="iconbtn iconbtn--accent" onClick={() => onOpenWeb?.(url)}>
            在窗格中打开
          </button>
        </div>
      )
    }
    case 'binary':
    default:
      return (
        <div className="preview__empty">
          <div style={{ fontSize: 22 }}>📦</div>
          <div>这类文件原型不预览</div>
          <div className="hint">产品版本会按扩展名接入真实预览器</div>
        </div>
      )
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

/* ---------- Markdown ---------- */

/**
 * Small Markdown renderer covering what the mock files use: headings, bold,
 * inline code, lists, quotes, rules, fenced code and tables. Deliberately not
 * a general parser — the product will ship a real one.
 */
function Markdown({ text, compact }: { text: string; compact: boolean }) {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  return (
    <div className={`preview__md${compact ? ' preview__md--compact' : ''}`}>
      {blocks.map((block, index) => {
        switch (block.type) {
          case 'h1':
            return <h1 key={index}>{renderInline(block.inline)}</h1>
          case 'h2':
            return <h2 key={index}>{renderInline(block.inline)}</h2>
          case 'h3':
            return <h3 key={index}>{renderInline(block.inline)}</h3>
          case 'p':
            return <p key={index}>{renderInline(block.inline)}</p>
          case 'quote':
            return <blockquote key={index}>{renderInline(block.inline)}</blockquote>
          case 'hr':
            return <hr key={index} />
          case 'code':
            return (
              <pre key={index} className="preview__code">
                {block.text}
              </pre>
            )
          case 'list':
            return (
              <ul key={index}>
                {block.items.map((item, i) => (
                  <li key={i}>{renderListItem(item)}</li>
                ))}
              </ul>
            )
          case 'table':
            return (
              <table key={index} className="preview__table">
                <thead>
                  <tr>
                    {block.head.map((cell, i) => (
                      <th key={i}>{renderInline(cell)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, r) => (
                    <tr key={r}>
                      {row.map((cell, c) => (
                        <td key={c}>{renderInline(cell)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          default:
            return null
        }
      })}
    </div>
  )
}

type Block =
  | { type: 'h1' | 'h2' | 'h3' | 'p' | 'quote'; inline: string }
  | { type: 'hr' }
  | { type: 'code'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'table'; head: string[]; rows: string[][] }

function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code
    if (line.trim().startsWith('```')) {
      const body: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        body.push(lines[i])
        i++
      }
      i++ // closing fence
      blocks.push({ type: 'code', text: body.join('\n') })
      continue
    }

    // Headings
    const heading = /^(#{1,3})\s+(.*)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      const type = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3'
      blocks.push({ type, inline: heading[2] })
      i++
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }

    // Blockquote
    if (line.trim().startsWith('>')) {
      const body: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        body.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ type: 'quote', inline: body.join(' ') })
      continue
    }

    // Table: a header row followed by a separator row
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1] ?? '')) {
      const head = splitRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]))
        i++
      }
      blocks.push({ type: 'table', head, rows })
      continue
    }

    // Lists (unordered and checkbox items)
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ''))
        i++
      }
      blocks.push({ type: 'list', items })
      continue
    }

    // Paragraph
    const body: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,3})\s/.test(lines[i]) &&
      !lines[i].trim().startsWith('```') &&
      !lines[i].trim().startsWith('>') &&
      !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])
    ) {
      body.push(lines[i])
      i++
    }
    blocks.push({ type: 'p', inline: body.join(' ') })
  }

  return blocks
}

function splitRow(line: string): string[] {
  return line
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

/**
 * Render inline Markdown marks: `code`, **bold**, *italic*.
 *
 * Returns React nodes rather than HTML so file content can never inject
 * markup into the page.
 */
function renderInline(text: string): React.ReactNode {
  const nodes: React.ReactNode[] = []
  // Split on code spans first so `**` inside code stays literal.
  const segments = text.split(/(`[^`]*`)/g)

  segments.forEach((segment, segmentIndex) => {
    if (/^`[^`]*`$/.test(segment)) {
      nodes.push(<code key={`c${segmentIndex}`}>{segment.slice(1, -1)}</code>)
      return
    }

    // Within a non-code segment, alternate bold and plain text.
    const parts = segment.split(/(\*\*[^*]+\*\*)/g)
    parts.forEach((part, partIndex) => {
      if (/^\*\*[^*]+\*\*$/.test(part)) {
        nodes.push(<strong key={`b${segmentIndex}-${partIndex}`}>{part.slice(2, -2)}</strong>)
        return
      }
      // Italic on a single asterisk pair.
      const italics = part.split(/(\*[^*]+\*)/g)
      italics.forEach((piece, pieceIndex) => {
        if (/^\*[^*]+\*$/.test(piece)) {
          nodes.push(<em key={`i${segmentIndex}-${partIndex}-${pieceIndex}`}>{piece.slice(1, -1)}</em>)
        } else if (piece) {
          nodes.push(piece)
        }
      })
    })
  })

  return nodes
}

/** A list item may begin with a checkbox: `- [ ]` or `- [x]`. */
function renderListItem(item: string): React.ReactNode {
  const todo = /^\[( |x|X)\]\s+(.*)$/.exec(item)
  if (todo) {
    const checked = todo[1].toLowerCase() === 'x'
    return (
      <span className="preview__todo">
        <span className={`preview__checkbox${checked ? ' preview__checkbox--on' : ''}`}>
          {checked ? '✓' : ''}
        </span>
        {renderInline(todo[2])}
      </span>
    )
  }
  return renderInline(item)
}

/* ---------- CSV ---------- */

function CsvTable({ text, compact }: { text: string; compact: boolean }) {
  const { head, rows } = useMemo(() => {
    const lines = text.trim().split(/\r?\n/)
    const head = (lines[0] ?? '').split(',').map((c) => c.trim())
    const rows = lines.slice(1).map((line) => line.split(',').map((c) => c.trim()))
    return { head, rows }
  }, [text])

  return (
    <div className={`preview__csv${compact ? ' preview__csv--compact' : ''}`}>
      <table className="preview__table">
        <thead>
          <tr>
            {head.map((cell, i) => (
              <th key={i}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(compact ? rows.slice(0, 5) : rows).map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td key={c}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {compact && rows.length > 5 && (
        <div className="hint" style={{ padding: '4px 8px' }}>
          还有 {rows.length - 5} 行
        </div>
      )}
    </div>
  )
}

/**
 * 预读预览内容。
 *
 * 悬停意图延迟只有 180ms，而读盘要几十毫秒 —— 如果等卡片挂载才开始读，
 * 用户看到的就是「延迟 + 读盘」。这里在 mouseenter 一开始就发起读取，
 * 卡片挂载时缓存已就绪，感知延迟就只剩那 180ms。
 *
 * 重复调用是安全的：同一个 key 命中缓存就直接返回，不会打两次 IPC。
 */
export function prefetchPreview(path: string, name: string): void {
  if (!path || !isElectron()) return
  const key = `${path}|${name}`
  if (cacheGet(key)) return
  const mediaKind = mediaKindFor(name)
  if (mediaKind) return
  const kind = kindFor(name)
  if (kind === 'binary') return

  if (kind === 'image') {
    void readImageDataUrl(path).then((result) => {
      cacheSet(
        key,
        result.ok && result.dataUrl
          ? { loading: false, content: { kind: 'image', dataUrl: result.dataUrl } }
          : { loading: false, error: result.error ?? '无法读取图片' },
      )
    })
    return
  }

  void readTextFile(path, 64 * 1024).then((result) => {
    cacheSet(
      key,
      result.ok
        ? { loading: false, content: { kind, text: result.text ?? '' } }
        : { loading: false, error: result.error ?? '无法读取文件' },
    )
  })
}