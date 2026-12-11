/**
 * FileList —— 文件列表视图容器。
 *
 * 五种视图（详细信息 / 图标 / 列表 / 内容 / 照片墙）共用一个入口：
 * 本组件只负责挑视图、详细视图的虚拟滚动、键盘导航与会话焦点；
 * 其余四种视图在 ./views/ 下，彼此独立、全部走 props。
 *
 * 本组件不读 store、不依赖 Pane.tsx 的内部状态，可以独立渲染（由 lead 接线）。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { rowHeight } from '../core/metrics'
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from 'react'
import type { FileEntry } from '../core/types'
import {
  EmptyState,
  FileGlyph,
  GitDotFor,
  formatSize,
  formatTime,
  glyphColor,
} from './views/IconView'
import IconView from './views/IconView'
import ListView from './views/ListView'
import ContentView from './views/ContentView'
import WallView from './views/WallView'
import { gitStatusIndex, useGitStatus } from '../core/fs-bridge'

export type ViewMode = 'detail' | 'icons' | 'list' | 'content' | 'wall'

export interface FileListProps {
  entries: FileEntry[]
  mode: ViewMode
  selected: string[]
  onSelect(path: string, additive: boolean): void
  onOpen(path: string): void
  onContextMenu?(path: string, x: number, y: number): void
  /**
   * 当前目录路径（可选）。只用于两件事：
   * 1. 切换目录时把滚动位置归零；
   * 2. 给非详细视图做 key，强制重挂以复位各自的滚动容器。
   * 不传也能工作，只是换目录后滚动位置不会自动回到顶部。
   */
  path?: string
}

/** 行高，必须与 app.css 里的 `--wg-row-h`（26px）一致。 */
/* 行高从 CSS 令牌读 —— 和 --wg-row-h 永远一致（见 core/metrics.ts）。 */
export const ROW_H = rowHeight()
/** 目录条目超过这个数时只渲染可见窗口（与 Pane.tsx 保持一致）。 */
export const VIRTUALIZE_ABOVE = 200
/** 窗口上下各多渲染几行，避免快速滚动时露白。 */
export const OVERSCAN = 8

const ROOT_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  // 既能填满 flex 列（窗格主体），也能填满定高块，便于接线。
  flex: '1 1 auto',
  minHeight: 0,
  height: '100%',
  outline: 'none',
}

const DETAIL_SCROLLER_STYLE: CSSProperties = {
  flex: '1 1 auto',
  minHeight: 0,
  overflow: 'auto',
  position: 'relative',
}

/* ------------------------------------------------------------------ *
 * 组件
 * ------------------------------------------------------------------ */

export function FileList(props: FileListProps) {
  const { entries, mode, selected, onSelect, onOpen, onContextMenu, path } = props

  /* Git 状态：只查一次，摊成"路径 → 状态码"的索引交给各视图。
   *
   * 视图组件不读 store、也不各自发请求：同一次渲染里所有行共用这一份索引。
   * 不是仓库 / 找不到 git 时 index 为 null，视图就什么都不画 —— 不显示"干净"，
   * 因为那会把"这里没有版本控制"说成"没有改动"。
   */
  const gitStatus = useGitStatus(path ?? '')
  const gitIndex = useMemo(() => gitStatusIndex(gitStatus), [gitStatus])

  const rootRef = useRef<HTMLDivElement>(null)
  const detailScrollRef = useRef<HTMLDivElement>(null)

  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(600)

  const selectedSet = useMemo(() => new Set(selected), [selected])
  const hasEntries = entries.length > 0
  const virtual = mode === 'detail' && entries.length > VIRTUALIZE_ABOVE

  /* ---- 详细视图的虚拟滚动窗口 -------------------------------------- */
  const windowStart = virtual ? Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN) : 0
  const windowEnd = virtual
    ? Math.min(entries.length, Math.ceil((scrollTop + viewportH) / ROW_H) + OVERSCAN)
    : entries.length
  const visibleEntries = virtual ? entries.slice(windowStart, windowEnd) : entries

  // 量视口高度；ResizeObserver 让窗格拖动/窗口缩放后窗口仍然正确。
  useEffect(() => {
    const element = detailScrollRef.current
    if (mode !== 'detail' || !element) return
    const measure = () => setViewportH(element.clientHeight || 600)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [mode, path, hasEntries])

  // 换目录（或换到详细视图）时从顶部开始：旧偏移会把窗口对准错误的行。
  useEffect(() => {
    setScrollTop(0)
    if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0
  }, [mode, path])

  /* ---- 键盘 ---------------------------------------------------------
   * 上下键移动选择，Enter 打开。焦点在根容器上（点击行时在 mousedown 阶段
   * 把焦点收回来），这样即使行本身不可聚焦也能用键盘。
   * ------------------------------------------------------------------ */
  const lastSelectedEntry = (): FileEntry | undefined => {
    if (!selected.length) return undefined
    const anchor = selected[selected.length - 1]
    return entries.find((entry) => entry.path === anchor)
  }

  /** 把选中行滚进视口；详细视图走窗口计算，其余视图直接 scrollIntoView。 */
  const revealRow = (entryPath: string, index: number) => {
    if (virtual) {
      const element = detailScrollRef.current
      if (!element) return
      const rowTop = index * ROW_H
      if (rowTop < element.scrollTop) {
        element.scrollTop = Math.max(0, rowTop - ROW_H * 2)
      } else if (rowTop + ROW_H > element.scrollTop + viewportH) {
        element.scrollTop = rowTop + ROW_H * 2 - viewportH
      }
      return
    }
    if (typeof window === 'undefined') return
    window.requestAnimationFrame(() => {
      const root = rootRef.current
      if (!root) return
      const rows = root.querySelectorAll<HTMLElement>('[data-file-path]')
      for (const row of rows) {
        if (row.dataset.filePath === entryPath) {
          row.scrollIntoView({ block: 'nearest' })
          return
        }
      }
    })
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') return
    // 带修饰键的组合留给全局快捷键（Ctrl+↑ 等），这里不截胡。
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (!entries.length) return

    event.preventDefault()

    const anchor = lastSelectedEntry()

    if (event.key === 'Enter') {
      onOpen((anchor ?? entries[0]).path)
      return
    }

    const direction = event.key === 'ArrowDown' ? 1 : -1
    const currentIndex = anchor ? entries.findIndex((entry) => entry.path === anchor.path) : -1
    let nextIndex: number
    if (currentIndex < 0) {
      nextIndex = direction > 0 ? 0 : entries.length - 1
    } else {
      nextIndex = Math.min(entries.length - 1, Math.max(0, currentIndex + direction))
    }

    const next = entries[nextIndex]
    if (!next || next.path === anchor?.path) return
    onSelect(next.path, false)
    revealRow(next.path, nextIndex)
  }

  const revealOnMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    // 行本身不可聚焦；把焦点交给根容器，键盘操作才有落点。
    if (event.target === rootRef.current) return
    rootRef.current?.focus({ preventScroll: true })
  }

  /* ---- 详细视图 ------------------------------------------------------ */
  const renderDetail = () => {
    if (!hasEntries) {
      return <EmptyState title="（空目录）" hint="拖入文件或网址，或从工具栏新建文件夹" />
    }
    return (
      <div
        ref={detailScrollRef}
        data-view="detail"
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        style={DETAIL_SCROLLER_STYLE}
      >
        {/* TODO(接线)：拖放（文件→文件夹、网址→.url）仍在 Pane.tsx 里实现，
            本组件只渲染与选择；接线时把 draggable / onDrop 挂到这里即可。 */}
        <div
          className="filelist"
          style={virtual ? { height: entries.length * ROW_H, position: 'relative' } : undefined}
        >
          <div
            style={
              virtual
                ? { transform: `translateY(${windowStart * ROW_H}px)`, willChange: 'transform' }
                : undefined
            }
          >
            {visibleEntries.map((entry) => {
              const isSelected = selectedSet.has(entry.path)
              return (
                <div
                  key={entry.path}
                  data-file-path={entry.path}
                  role="option"
                  aria-selected={isSelected}
                  title={entry.path}
                  className={`filerow${isSelected ? ' filerow--selected' : ''}`}
                  onClick={(event) => {
                    /* 点行时把焦点交给列表根容器。
                     *
                     * 只在根上挂 onMouseDownCapture 不够可靠：实测点完行之后
                     * activeElement 还是 BODY，于是紧接着按 Enter 没有任何落点，
                     * 用户会以为"回车打开文件夹"这个基本操作坏了。
                     * 键盘优先是文件管理器的基本功（Total Commander 的核心就是
                     * 能闭着眼睛操作），这里多写一行换确定性。 */
                    rootRef.current?.focus({ preventScroll: true })
                    onSelect(entry.path, event.ctrlKey || event.metaKey)
                  }}
                  onDoubleClick={() => onOpen(entry.path)}
                  onContextMenu={(event) => {
                    if (!onContextMenu) return
                    event.preventDefault()
                    onContextMenu(entry.path, event.clientX, event.clientY)
                  }}
                >
                  <span
                    className="filerow__icon"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: glyphColor(entry),
                    }}
                  >
                    <FileGlyph entry={entry} size={14} />
                  </span>
                  <GitDotFor index={gitIndex} path={entry.path} />
                  <span className="filerow__name">{entry.name}</span>
                  {entry.url && <span className="badge">网页</span>}
                  <span className="filerow__size">
                    {entry.type === 'directory' ? '' : formatSize(entry.size)}
                  </span>
                  <span className="filerow__time">{formatTime(entry.modified)}</span>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    )
  }

  /* ---- 其余四种视图 -------------------------------------------------- */
  const viewProps = { entries, selected, onSelect, onOpen, onContextMenu, gitIndex }
  // key=path 让换目录时视图重挂：各视图的滚动容器随之回到顶部。
  const viewKey = path ?? 'default'

  const renderView = () => {
    switch (mode) {
      case 'icons':
        return <IconView key={viewKey} {...viewProps} />
      case 'list':
        return <ListView key={viewKey} {...viewProps} />
      case 'content':
        return <ContentView key={viewKey} {...viewProps} />
      case 'wall':
        return <WallView key={viewKey} {...viewProps} />
      default:
        return renderDetail()
    }
  }

  return (
    <div
      ref={rootRef}
      className="weave-filelist"
      role="listbox"
      aria-label="文件列表"
      aria-multiselectable="true"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onMouseDownCapture={revealOnMouseDown}
      style={ROOT_STYLE}
    >
      {renderView()}
    </div>
  )
}

export default FileList
