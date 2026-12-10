/**
 * WallView —— 照片墙视图。
 *
 * 图片显示主进程生成的真实缩略图：色块渐变保留为占位，缩略图到达后在同一个
 * 108px 高的盒子里淡入（图片绝对定位，不参与布局，所以照片墙不会跳动）。
 * 视频与非图片仍然只有占位块和图标——缩略图服务只处理图片。
 *
 * 数据全部来自 props；组件不读 store。
 */

import { useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  EmptyState,
  FileGlyph,
  Thumbnail,
  formatSize,
  glyphColor,
  isImageEntry,
  isVideoEntry,
  type EntryViewProps,
} from './IconView'
import { VIRTUALIZE_ABOVE, revealItem, useVirtualGrid } from './useVirtualGrid'
import type { FileEntry } from '../../core/types'

/**
 * 六种占位渐变，全部由 CSS 变量组合，避免任何字面色值。
 * 对应 mockup-2-views.html 的 .g1~.g6，深浅主题自动跟随 tokens。
 */
const WALL_GRADIENTS = [
  'linear-gradient(135deg, var(--wg-bg-active), var(--wg-bg-sunken))',
  'linear-gradient(135deg, var(--wg-accent-soft), var(--wg-bg-sunken))',
  'linear-gradient(135deg, var(--wg-bg-hover), var(--wg-bg-raised))',
  'linear-gradient(135deg, var(--wg-border-strong), var(--wg-bg-sunken))',
  'linear-gradient(135deg, var(--wg-accent-soft), var(--wg-bg-active))',
  'linear-gradient(135deg, var(--wg-bg-sunken), var(--wg-bg-hover))',
]

/** 按路径稳定地挑一个渐变，保证同一条目每次刷新颜色一致。 */
function gradientFor(path: string): string {
  let hash = 0
  for (let index = 0; index < path.length; index += 1) {
    hash = (hash * 31 + path.charCodeAt(index)) % 100000007
  }
  return WALL_GRADIENTS[hash % WALL_GRADIENTS.length]
}

/** 去掉扩展名的显示名，用作色块里的标签。 */
function baseNameOf(name: string): string {
  return name.replace(/\.[^.]+$/, '')
}

function isVisual(entry: FileEntry): boolean {
  return isImageEntry(entry) || isVideoEntry(entry)
}

/** 窗口化参数：照片墙列宽 160px、行高 140px、块间距 4px。 */
const WALL_MIN_COLUMN_W = 160
const WALL_ROW_H = 140
const WALL_GAP = 4

const WALL_GRID_TEMPLATE = 'repeat(auto-fill, minmax(180px, 1fr))'
const WALL_PADDING = 14

/** 窗口化时的网格：列数由容器宽度给出，行高固定（含间距）。 */
function windowGridStyle(columns: number, top: number): CSSProperties {
  return {
    position: 'absolute',
    top,
    left: 0,
    right: 0,
    display: 'grid',
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
    columnGap: WALL_GAP,
    rowGap: WALL_GAP,
    gridAutoRows: WALL_ROW_H - WALL_GAP,
    padding: `0 ${WALL_PADDING}px`,
    boxSizing: 'border-box',
    alignContent: 'start',
  }
}

/**
 * 照片墙视图。
 *
 * 缩略图由 IconView 的 <Thumbnail> 提供：进入视口才请求、模块级缓存复用，
 * 占位色块先画，缩略图到达后淡入。窗口化只改变「有多少块同时存在于 DOM」，
 * 不改变懒加载：IntersectionObserver 仍然按块观察自己。
 *
 * TODO：mockup 按拍摄时间排序；排序策略属于 FileList / store 的职责，本组件
 * 保持传入顺序，保证键盘上下选择与其它视图一致。
 */
export default function WallView(props: EntryViewProps) {
  const { entries, selected, onSelect, onOpen, onContextMenu } = props
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const [hovered, setHovered] = useState<string | null>(null)

  const virtual = entries.length > VIRTUALIZE_ABOVE
  const grid = useVirtualGrid({
    count: entries.length,
    minColumnWidth: WALL_MIN_COLUMN_W,
    rowHeight: WALL_ROW_H,
  })
  const anchor = selected.length ? selected[selected.length - 1] : null

  // 键盘导航可能把选中项移出已渲染的窗口：直接滚容器，让目标块重新进入窗口。
  useEffect(() => {
    if (!virtual || !anchor) return
    const index = entries.findIndex((entry) => entry.path === anchor)
    if (index < 0) return
    revealItem(grid.containerRef.current, index, grid.columns, WALL_ROW_H)
  }, [virtual, anchor, grid.columns, entries])

  if (entries.length === 0) {
    return <EmptyState title="（空目录）" hint="照片墙会用色块占位显示图片与视频" />
  }

  const renderEntry = (entry: FileEntry) => {
    const isSelected = selectedSet.has(entry.path)
    const isHovered = hovered === entry.path
    const visual = isVisual(entry)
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
          borderRadius: 'var(--wg-radius-md)',
          overflow: 'hidden',
          border: `1px solid ${
            isSelected
              ? 'var(--wg-accent)'
              : isHovered
                ? 'var(--wg-border-strong)'
                : 'var(--wg-border)'
          }`,
          boxShadow: isSelected ? '0 0 0 1px var(--wg-accent)' : 'none',
          background: 'var(--wg-bg-raised)',
          cursor: 'default',
          userSelect: 'none',
          ...(virtual ? { boxSizing: 'border-box' as const, height: '100%' } : null),
        }}
      >
        <Thumbnail
          entry={entry}
          maxSize={320}
          fit="cover"
          radius={0}
          style={{
            width: '100%',
            height: 108,
            /* 非媒体项也要有颜色。
             *
             * 原来这里对所有非图片一律用 sunken 背景 + faint 颜色的灰色字形：
             * 打开一个"全是文件夹"的目录时，整屏是同一种深灰 + 同一个灰色文件夹，
             * 读不出任何差别。照片墙是给媒体用的视图，但它必须能优雅降级 ——
             * 资源管理器/Finder 的图标视图里文件夹是有颜色的，就是这个道理。 */
            background: visual
              ? gradientFor(entry.path)
              : `color-mix(in srgb, ${glyphColor(entry)} 14%, var(--wg-bg-sunken))`,
            color: visual ? 'var(--wg-text)' : glyphColor(entry),
            fontSize: 11,
          }}
          placeholder={
            visual ? (
              <span
                style={{
                  maxWidth: '100%',
                  padding: '0 8px',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  opacity: 0.9,
                }}
              >
                {baseNameOf(entry.name)}
              </span>
            ) : (
              <FileGlyph entry={entry} size={entry.type === 'directory' ? 38 : 32} />
            )
          }
        />
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            gap: 6,
            padding: '6px 8px',
            fontSize: 11.5,
            color: 'var(--wg-text)',
          }}
        >
          <span
            style={{
              minWidth: 0,
              fontWeight: entry.type === 'directory' ? 600 : 400,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {entry.name}
          </span>
          <span
            style={{
              flexShrink: 0,
              color: 'var(--wg-text-faint)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {entry.type === 'directory' ? '' : formatSize(entry.size)}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={grid.containerRef}
      data-view="wall"
      style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto' }}
    >
      {virtual ? (
        <div
          style={grid.style}
          data-virtual="wall"
          data-columns={grid.columns}
          data-row-start={grid.rows.start}
          data-row-end={grid.rows.end}
        >
          <div style={windowGridStyle(grid.columns, grid.rows.start * WALL_ROW_H)}>
            {entries
              .slice(
                grid.rows.start * grid.columns,
                Math.min(entries.length, grid.rows.end * grid.columns),
              )
              .map(renderEntry)}
          </div>
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: WALL_GRID_TEMPLATE,
            gap: 10,
            padding: WALL_PADDING,
            alignContent: 'start',
          }}
        >
          {entries.map(renderEntry)}
        </div>
      )}
    </div>
  )
}

