/**
 * ListView —— 列表视图（紧凑条目、多栏平铺，快速横向扫目录）。
 *
 * 数据全部来自 props；组件不读 store。
 */

import { useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  EmptyState,
  FileGlyph,
  formatSize,
  glyphColor,
  type EntryViewProps,
} from './IconView'

const gridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))',
  gap: 2,
  padding: '10px 14px',
  alignContent: 'start',
}

const NAME_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

/**
 * 列表视图。
 *
 * mockup 里是 Miller 式「按子目录分栏」，那需要逐层列出子目录的内容；
 * 本组件的输入只有当前目录的 entries，所以先做等价的紧凑多栏平铺。
 *
 * TODO(接线)：若之后要让每一栏显示子目录内容，需要新增 `columns` 数据源
 * （每栏一个 entries 数组），届时再按列渲染；当前保持单层、全量渲染。
 */
export default function ListView(props: EntryViewProps) {
  const { entries, selected, onSelect, onOpen, onContextMenu } = props
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const [hovered, setHovered] = useState<string | null>(null)

  if (entries.length === 0) {
    return <EmptyState title="（空目录）" hint="切换回详细信息视图可以新建文件夹" />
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
                alignItems: 'center',
                gap: 7,
                height: 24,
                padding: '0 8px',
                borderRadius: 'var(--wg-radius-sm)',
                fontSize: 12,
                cursor: 'default',
                userSelect: 'none',
                whiteSpace: 'nowrap',
                color: isSelected ? 'var(--wg-text)' : 'var(--wg-text-muted)',
                background: isSelected
                  ? 'var(--wg-accent-soft)'
                  : isHovered
                    ? 'var(--wg-bg-hover)'
                    : 'transparent',
              }}
            >
              <span style={{ color: glyphColor(entry), display: 'inline-flex' }}>
                <FileGlyph entry={entry} size={13} />
              </span>
              <span style={NAME_STYLE}>{entry.name}</span>
              <span
                style={{
                  flexShrink: 0,
                  fontSize: 11,
                  color: 'var(--wg-text-faint)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {entry.type === 'directory' ? '' : formatSize(entry.size)}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
