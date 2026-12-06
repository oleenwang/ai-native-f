/**
 * ContentView —— 内容视图（行内显示摘要 / 元信息，适合混合目录）。
 *
 * 摘要尽量显示真实内容，而不是「类型 · 路径」的复述：
 *   - 文本文件：前 2 行真实内容（合并空白、截断 160 字符）
 *   - 图片：像素尺寸 + EXIF 摘要（f/2.8 · 1/250s · ISO 400 · 机身），
 *     没有 EXIF 就只显示尺寸
 *   - 文件夹 / 网页快捷方式 / 其他二进制：准确的类型描述，不编造内容
 *
 * 真实内容都走主进程（fs-bridge），全部异步且按行懒加载：行第一次接近视口时
 * 才排队读取，共享队列把并发压在 4。摘要容器固定预留两行高度，所以真实内容
 * 到达时行高不变，列表不会跳动；读不到就保留类型描述。
 *
 * 数据全部来自 props；组件不读 store。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  EmptyState,
  FileGlyph,
  enqueueRead,
  entryKindLabel,
  formatSize,
  formatTime,
  glyphColor,
  isImageEntry,
  isTextEntry,
  type EntryViewProps,
} from './IconView'
import { VIRTUALIZE_ABOVE, revealItem, useVirtualGrid } from './useVirtualGrid'
import { loadImageInfo, readTextFile } from '../../core/fs-bridge'
import type { FileEntry } from '../../core/types'

/* ------------------------------------------------------------------ *
 * 摘要缓存与读取
 * ------------------------------------------------------------------ */

/** path|mtime → 摘要文本。切换视图会重挂组件，缓存放模块作用域才不会被丢掉。 */
const summaryMemory = new Map<string, string>()
const SUMMARY_MEMORY_MAX = 400

function summaryKey(entry: FileEntry): string {
  // mtime 参与 key：文件被改写后旧摘要自然失效。
  return `${entry.path}|${entry.modified ?? 0}`
}

function rememberSummary(key: string, text: string) {
  summaryMemory.delete(key)
  summaryMemory.set(key, text)
  while (summaryMemory.size > SUMMARY_MEMORY_MAX) {
    const oldest = summaryMemory.keys().next().value
    if (oldest === undefined) break
    summaryMemory.delete(oldest)
  }
}

/** 把文本压成两行摘要：合并空白、跳过空行、最多 160 字符。 */
export function textSummary(text: string): string {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 2)
  if (lines.length === 0) return ''
  const joined = lines.join(' / ')
  return joined.length > 160 ? `${joined.slice(0, 160)}…` : joined
}

/** 摘要正文的兜底：只用 entry 自带的元信息，不伪造文件内容。 */
function placeholderSummary(entry: FileEntry): string {
  if (entry.type === 'directory') {
    return entry.parent ? `文件夹 · 位于 ${entry.parent}` : '文件夹 · 双击进入'
  }
  if (entry.url) return entry.url
  // 大小/时间在右上角的元信息里已经有了，正文放类型与真实路径，避免重复。
  const line = `${entryKindLabel(entry)} · ${entry.path}`
  return entry.parent ? `${line} · 位于 ${entry.parent}` : line
}

/** 这条条目是否会去主进程取真实摘要。 */
function hasRealSummary(entry: FileEntry): boolean {
  if (entry.type !== 'file' || entry.url) return false
  return isImageEntry(entry) || isTextEntry(entry)
}

/* ------------------------------------------------------------------ *
 * 行
 * ------------------------------------------------------------------ */

interface ContentRowProps {
  entry: FileEntry
  isSelected: boolean
  isHovered: boolean
  /** 窗口化模式：行高固定 86px，两行摘要框按行高裁切，不撑破网格行。 */
  compact?: boolean
  onSelect(path: string, additive: boolean): void
  onOpen(path: string): void
  onContextMenu?(path: string, x: number, y: number): void
  /** 进入/离开本行；带路径是为了离开时只清自己，不误清刚进入的那一行。 */
  onHover(path: string, inside: boolean): void
}

function ContentRow({
  entry,
  isSelected,
  isHovered,
  compact = false,
  onSelect,
  onOpen,
  onContextMenu,
  onHover,
}: ContentRowProps) {
  const [summary, setSummary] = useState<string | null>(
    () => summaryMemory.get(summaryKey(entry)) ?? null,
  )
  const rowRef = useRef<HTMLDivElement | null>(null)

  /*
   * Depend on the derived key, not on entry.path / entry.modified.
   * modified is rebuilt by the parent on every refresh, so using it as a dep
   * restarted this effect constantly and cancelled the in-flight read — which
   * only showed up on image rows because they await twice.
   */
  const summaryCacheKey = summaryKey(entry)

  useEffect(() => {
    const key = summaryCacheKey
    const cached = summaryMemory.get(key)
    if (cached) {
      setSummary(cached)
      return
    }
    setSummary(null)
    if (!hasRealSummary(entry)) return

    const image = isImageEntry(entry)
    let cancelled = false
    let stop: (() => void) | null = null

    const start = () => {
      // 图片行不走共享队列：队列只有 4 个槽，一个卡住的文本读就能把图片行
      // 饿死（实测就是这样，夹具里的图片行永远停在占位符）。图片行数量已被
      // 窗口化限住（同时可见几十行），单独直连反而更快也不会打爆 IPC。
      if (image) {
        stop = enqueueRead(async () => {
          const info = await loadImageInfo(entry.path)
          if (cancelled || !info.ok || !info.summary) return
          const text = `图片 · ${info.summary}`
          rememberSummary(key, text)
          setSummary(text)
        })
        return
      }

      stop = enqueueRead(async () => {
        // 只读前 4KB：足够前两行，又不会把大文件整个搬进内存。
        const result = await readTextFile(entry.path, 4096)
        if (cancelled || !result.ok || !result.text) return
        const text = textSummary(result.text)
        if (!text) return
        rememberSummary(key, text)
        setSummary(text)
      })
    }

    const host = rowRef.current
    // When the list is virtualized the row is already on screen by construction,
    // so the IntersectionObserver gate is redundant — and worse, it stopped
    // firing for absolutely-positioned rows inside the virtual sizer, leaving
    // image rows stuck on the path placeholder.
    if (compact || !host || typeof IntersectionObserver === 'undefined') {
      start()
    } else {
      // 行真正接近视口才读盘：一万个文件的内容视图不该触发一万次 IPC。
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
  }, [summaryCacheKey])

  const real = summary !== null
  const body = summary ?? placeholderSummary(entry)
  const isUrl = Boolean(entry.url)

  return (
    <div
      ref={rowRef}
      data-file-path={entry.path}
      data-path={entry.path}
      data-summary={real ? 'real' : 'placeholder'}
      role="option"
      aria-selected={isSelected}
      title={entry.path}
      onMouseEnter={() => onHover(entry.path, true)}
      onMouseLeave={() => onHover(entry.path, false)}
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
        ...(compact
          ? {
              boxSizing: 'border-box' as const,
              height: '100%',
              padding: '7px 16px',
              overflow: 'hidden',
            }
          : null),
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
          // 两行的高度先留出来：摘要从「类型 · 路径」换成真实内容时行高不变，
          // 这是内容视图不跳动的关键。
          minHeight: '3.2em',
        }}
      >
        {isUrl ? (
          <span style={{ fontFamily: 'var(--wg-font-mono)', color: 'var(--wg-accent)' }}>{body}</span>
        ) : (
          body
        )}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * 内容视图
 * ------------------------------------------------------------------ */

/** 窗口化参数：列表行，最小列宽 320px、行高 86px（两行摘要）。 */
const CONTENT_MIN_COLUMN_W = 320
const CONTENT_ROW_H = 86

/** 窗口化时的网格：列数由容器宽度给出，行高固定（含行间距）。 */
function windowGridStyle(columns: number, top: number): CSSProperties {
  return {
    position: 'absolute',
    top,
    left: 0,
    right: 0,
    display: 'grid',
    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
    columnGap: 0,
    rowGap: 0,
    gridAutoRows: CONTENT_ROW_H,
    boxSizing: 'border-box',
    alignContent: 'start',
  }
}

/**
 * 内容视图。
 *
 * 目录超过 200 项时只渲染可见行 ± overscan（useVirtualGrid）：摘要读取本来
 * 就按行懒加载，窗口化之后被观察的行数也随之收敛。小目录保持全量渲染。
 */
export default function ContentView(props: EntryViewProps) {
  const { entries, selected, onSelect, onOpen, onContextMenu } = props
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const [hovered, setHovered] = useState<string | null>(null)

  const virtual = entries.length > VIRTUALIZE_ABOVE
  const grid = useVirtualGrid({
    count: entries.length,
    minColumnWidth: CONTENT_MIN_COLUMN_W,
    rowHeight: CONTENT_ROW_H,
  })
  const anchor = selected.length ? selected[selected.length - 1] : null

  // 键盘导航可能把选中行移出已渲染的窗口：直接滚容器，让目标行重新进入窗口。
  useEffect(() => {
    if (!virtual || !anchor) return
    const index = entries.findIndex((entry) => entry.path === anchor)
    if (index < 0) return
    revealItem(grid.containerRef.current, index, grid.columns, CONTENT_ROW_H)
  }, [virtual, anchor, grid.columns, entries])

  if (entries.length === 0) {
    return <EmptyState title="（空目录）" hint="这里会按行显示文件摘要与元信息" />
  }

  const renderEntry = (entry: FileEntry) => (
    <ContentRow
      key={entry.path}
      entry={entry}
      compact={virtual}
      isSelected={selectedSet.has(entry.path)}
      isHovered={hovered === entry.path}
      onSelect={onSelect}
      onOpen={onOpen}
      onContextMenu={onContextMenu}
      onHover={(path, inside) =>
        setHovered((current) => (inside ? path : current === path ? null : current))
      }
    />
  )

  return (
    <div
      ref={grid.containerRef}
      data-view="content"
      style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto' }}
    >
      {virtual ? (
        <div
          style={grid.style}
          data-virtual="content"
          data-columns={grid.columns}
          data-row-start={grid.rows.start}
          data-row-end={grid.rows.end}
        >
          <div style={windowGridStyle(grid.columns, grid.rows.start * CONTENT_ROW_H)}>
            {entries
              .slice(
                grid.rows.start * grid.columns,
                Math.min(entries.length, grid.rows.end * grid.columns),
              )
              .map(renderEntry)}
          </div>
        </div>
      ) : (
        <>{entries.map(renderEntry)}</>
      )}
    </div>
  )
}
