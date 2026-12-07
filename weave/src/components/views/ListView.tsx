/**
 * ListView —— 列表视图（紧凑条目、多栏平铺，快速横向扫目录）。
 *
 * 数据全部来自 props；组件不读 store。
 */

import { useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import type { FileEntry } from '../../core/types'
import {
  EmptyState,
  FileGlyph,
  GitDotFor,
  formatSize,
  glyphColor,
  type EntryViewProps,
} from './IconView'
import { VIRTUALIZE_ABOVE, revealItem, useVirtualGrid } from './useVirtualGrid'

/** 窗口化参数：紧凑多栏，列宽 220px、行高 24px。 */
const LIST_MIN_COLUMN_W = 220
const LIST_ROW_H = 24
const LIST_COLUMN_GAP = 2

const gridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))',
  gap: 2,
  padding: '10px 14px',
  alignContent: 'start',
}

/** 窗口化时的多栏网格：列数由容器宽度给出，每秒一行 24px。 */
function windowGridStyle(columns: number, top: number): CSSProperties {
  return {
    position: 'absolute',
    top,
    left: 0,
    right: 0,
    display: 'grid',
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
    columnGap: LIST_COLUMN_GAP,
    rowGap: 0,
    gridAutoRows: LIST_ROW_H,
    padding: '0 14px',
    boxSizing: 'border-box',
    alignContent: 'start',
  }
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
 * 目录超过 200 项时只渲染可见行 ± overscan（useVirtualGrid）；小目录保持全量
 * 渲染，与窗口化之前完全一致。
 *
 * TODO(接线)：若之后要让每一栏显示子目录内容，需要新增 `columns` 数据源
 * （每栏一个 entries 数组），届时再按列渲染。
 */
export default function ListView(props: EntryViewProps) {
  const { entries, selected, onSelect, onOpen, onContextMenu, gitIndex } = props
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const [hovered, setHovered] = useState<string | null>(null)

  const virtual = entries.length > VIRTUALIZE_ABOVE
  const grid = useVirtualGrid({
    count: entries.length,
    minColumnWidth: LIST_MIN_COLUMN_W,
    rowHeight: LIST_ROW_H,
  })
  const anchor = selected.length ? selected[selected.length - 1] : null

  // 键盘导航可能把选中项移出已渲染的窗口：直接滚容器，让目标行重新进入窗口。
  useEffect(() => {
    if (!virtual || !anchor) return
    const index = entries.findIndex((entry) => entry.path === anchor)
    if (index < 0) return
    revealItem(grid.containerRef.current, index, grid.columns, LIST_ROW_H)
  }, [virtual, anchor, grid.columns, entries])

  if (entries.length === 0) {
    return <EmptyState title="（空目录）" hint="切换回详细信息视图可以新建文件夹" />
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
          alignItems: 'center',
          gap: 7,
          height: 24,
          padding: '0 8px',
          borderRadius: 'var(--wg-radius-sm)',
          fontSize: 12,
          cursor: 'default',
          userSelect: 'none',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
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
        {/* Git 色标放在文件名之前：一眼扫一列，和 `git status` 的输出顺序一致。 */}
        <GitDotFor index={gitIndex} path={entry.path} />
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
  }

  return (
    <div
      ref={grid.containerRef}
      data-view="list"
      style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto' }}
    >
      {virtual ? (
        <div
          style={grid.style}
          data-virtual="list"
          data-columns={grid.columns}
          data-row-start={grid.rows.start}
          data-row-end={grid.rows.end}
        >
          <div style={windowGridStyle(grid.columns, grid.rows.start * LIST_ROW_H)}>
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
