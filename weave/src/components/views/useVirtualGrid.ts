/**
 * useVirtualGrid —— 网格 / 多栏列表视图的窗口化 hook。
 *
 * 详细视图的窗口化是行式的（FileList / Pane 里 26px 行高 + 200 条阈值），
 * 那套算法不能直接套到图标网格、照片墙和内容视图上：它们的列数由容器宽度
 * 决定，行高也各不相同。这里把「容器宽度 → 列数 → 可见行窗口」抽成一个 hook，
 * 四个视图共用，避免四份容易写歪的滚动计算。
 *
 * 设计约束：
 *   - 容器内滚动，不是 window 滚动。容器就是视图自己那个 `overflow: auto`
 *     的 div（`.pane__body` 内层），滚动的永远是它，不是文档。
 *   - 不引依赖：ResizeObserver + passive scroll 监听已经够用。
 *   - 小目录不窗口化：`count <= VIRTUALIZE_ABOVE` 时视图仍然全量渲染，
 *     hook 只返回覆盖全部条目的窗口，不做任何额外工作。
 */

import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'

/**
 * 超过这个条目数才窗口化。
 *
 * 与详细视图（FileList / Pane 里的 VIRTUALIZE_ABOVE）保持一致：小目录全量渲染
 * 更简单，也不用为几十个节点多付一层窗口计算。
 */
export const VIRTUALIZE_ABOVE = 200

/** 窗口上下各多渲染的行数；快速滚动时靠它兜住露白。 */
export const DEFAULT_OVERSCAN = 4

export interface VirtualGridOptions {
  /** 条目总数。 */
  count: number
  /** 单列最小宽度；容器宽度除以它就是列数。 */
  minColumnWidth: number
  /** 行高（含行间距），窗口计算与 sizer 高度都用这个数。 */
  rowHeight: number
  /** 上下各多渲染几行，默认 DEFAULT_OVERSCAN。 */
  overscan?: number
}

export interface VirtualGridResult {
  /**
   * 挂到滚动容器上（`overflow: auto` 的那个 div）。
   *
   * 类型写 `RefObject<HTMLDivElement>` 而不是 `RefObject<HTMLDivElement | null>`：
   * 后者是 React 19 的写法，React 18 的 `ref` prop 不接受它（tsc 会报
   * "not assignable to LegacyRef"）。React 18 的 `useRef<HTMLDivElement>(null)`
   * 返回的正是 `RefObject<HTMLDivElement>`，current 是只读的可空值。
   */
  containerRef: RefObject<HTMLDivElement>
  /** 当前渲染的行窗口（行号，end 不含）。 */
  rows: { start: number; end: number }
  /** 撑起总高度的内层 sizer 样式：`height = 总行数 × rowHeight`。 */
  style: CSSProperties
  /** 由容器宽度算出的列数。 */
  columns: number
}

/**
 * 计算可见窗口。
 *
 * 列数只用容器宽度：`columns = max(1, floor(width / minColumnWidth))`。宽度为 0
 * （首次挂载、还没量到）时列数为 1，下一帧测量后立刻修正。
 */
export function useVirtualGrid(options: VirtualGridOptions): VirtualGridResult {
  const { count, minColumnWidth, rowHeight, overscan = DEFAULT_OVERSCAN } = options
  const containerRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
  const [scrollTop, setScrollTop] = useState(0)

  const active = count > VIRTUALIZE_ABOVE

  // 量容器尺寸。窗口缩放、窗格拖动、滚动条出现都会改变 clientWidth，从而改变列数。
  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const measure = () => setViewport({ width: element.clientWidth, height: element.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // 容器内滚动：passive 监听，不拦滚动手感；只在需要窗口化时才订阅。
  useEffect(() => {
    if (!active) {
      setScrollTop(0)
      return
    }
    const element = containerRef.current
    if (!element) return
    const onScroll = () => setScrollTop(element.scrollTop)
    element.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
    return () => element.removeEventListener('scroll', onScroll)
  }, [active, count])

  const columns = Math.max(1, Math.floor(viewport.width / minColumnWidth))
  const totalRows = Math.ceil(count / columns)
  // 还没量到高度时按 8 行估一个窗口，避免第一帧只渲染零行。
  const viewportHeight = viewport.height || rowHeight * 8

  const start = active ? Math.max(0, Math.floor(scrollTop / rowHeight) - overscan) : 0
  const end = active
    ? Math.min(totalRows, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan)
    : totalRows

  const style: CSSProperties = { position: 'relative', height: totalRows * rowHeight }

  return { containerRef, rows: { start, end }, style, columns }
}

/**
 * 把第 index 个条目滚进容器视口。
 *
 * 窗口化之后，键盘导航的目标行很可能还没渲染，DOM 里根本找不到它（FileList 的
 * revealRow 对非详细视图是 querySelector + scrollIntoView）。所以视图在选中项
 * 变化时用这个函数直接把容器滚到位：滚动触发窗口重算，目标行随后被渲染出来。
 */
export function revealItem(
  container: HTMLElement | null,
  index: number,
  columns: number,
  rowHeight: number,
): void {
  if (!container || index < 0) return
  const columnCount = Math.max(1, columns)
  const rowTop = Math.floor(index / columnCount) * rowHeight
  const rowBottom = rowTop + rowHeight
  const viewTop = container.scrollTop
  const viewBottom = viewTop + container.clientHeight

  if (rowTop < viewTop) {
    container.scrollTop = Math.max(0, rowTop - rowHeight * 2)
  } else if (rowBottom > viewBottom) {
    container.scrollTop = rowBottom + rowHeight * 2 - container.clientHeight
  }
}
