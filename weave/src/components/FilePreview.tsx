import { useMemo } from 'react'
import { readMockFile, urlFromShortcut, type MockFileContent } from '../mock/content'

/**
 * File preview.
 *
 * Dispatches on the mock content kind rather than on the extension, so adding
 * a format means adding a renderer, not another `if (name.endsWith(...))`.
 */

interface Props {
  name: string
  /** Rendered as the empty state when the file has no renderable content. */
  onOpenWeb?: (url: string) => void
  compact?: boolean
}

export default function FilePreview({ name, onOpenWeb, compact = false }: Props) {
  const content = useMemo(() => readMockFile(name), [name])
  return <PreviewBody content={content} name={name} onOpenWeb={onOpenWeb} compact={compact} />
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
          <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content.imageSvg ?? '')}`} alt={name} />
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
