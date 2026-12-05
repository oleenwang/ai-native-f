/**
 * ContentView —— 内容视图（行内显示摘要 / 元信息，适合混合目录）。
 *
 * 数据全部来自 props；组件不读 store，也不自己读取文件内容。
 */

import { useMemo, useState } from 'react'
import {
  EmptyState,
  FileGlyph,
  entryKindLabel,
  formatSize,
  formatTime,
  glyphColor,
  type EntryViewProps,
} from './IconView'
import type { FileEntry } from '../../core/types'

/** 摘要正文：只用 entry 自带的元信息，不伪造文件内容。 */
function summaryFor(entry: FileEntry): string {
  if (entry.type === 'directory') {
    return entry.parent ? `文件夹 · 位于 ${entry.parent}` : '文件夹 · 双击进入'
  }
  if (entry.url) return entry.url
  // 大小/时间在右上角的元信息里已经有了，正文放类型与真实路径，避免重复。
  const line = `${entryKindLabel(entry)} · ${entry.path}`
  return entry.parent ? `${line} · 位于 ${entry.parent}` : line
}

/**
 * 内容视图。
 *
 * TODO(接线)：mockup 里这一行显示的是正文摘要 / EXIF / 代码片段，需要真实的
 * 文件内容。等 FilePreview / fs-bridge 的读取能力接进 props 后，把 summaryFor
 * 换成每条 entry 的 content 摘要（建议给本组件加可选的 `summaries?: Record<string,
 * string>` prop，由 FileList 透传），现在先显示准确的元信息，不编造内容。
 */
export default function ContentView(props: EntryViewProps) {
  const { entries, selected, onSelect, onOpen, onContextMenu } = props
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const [hovered, setHovered] = useState<string | null>(null)

  if (entries.length === 0) {
    return <EmptyState title="（空目录）" hint="这里会按行显示文件摘要与元信息" />
  }

  return (
    <div style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto' }}>
      {entries.map((entry) => {
        const isSelected = selectedSet.has(entry.path)
        const isHovered = hovered === entry.path
        const summary = summaryFor(entry)
        const isUrl = Boolean(entry.url)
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
              padding: '12px 16px',
              borderBottom: '1px solid var(--wg-border)',
              cursor: 'default',
              userSelect: 'none',
              background: isSelected
                ? 'var(--wg-accent-soft)'
                : isHovered
                  ? 'var(--wg-bg-hover)'
                  : 'transparent',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
              <span style={{ color: glyphColor(entry), display: 'inline-flex' }}>
                <FileGlyph entry={entry} size={15} />
              </span>
              <span
                style={{
                  color: 'var(--wg-text)',
                  fontSize: 12.5,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {entry.name}
              </span>
              <span
                style={{
                  marginLeft: 'auto',
                  flexShrink: 0,
                  fontSize: 11,
                  color: 'var(--wg-text-faint)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {formatSize(entry.size)}
                {entry.size !== undefined && entry.modified ? ' · ' : ''}
                {formatTime(entry.modified)}
              </span>
            </div>
            <div
              style={{
                fontSize: 12,
                lineHeight: 1.6,
                color: 'var(--wg-text-muted)',
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                wordBreak: 'break-word',
              }}
            >
              {isUrl ? (
                <span style={{ fontFamily: 'var(--wg-font-mono)', color: 'var(--wg-accent)' }}>
                  {summary}
                </span>
              ) : (
                summary
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
