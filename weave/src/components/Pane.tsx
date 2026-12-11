import { useEffect, useMemo, useRef, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { createUrlShortcut, moveEntry } from '../mock/fs'
import { isElectron, listDirectory, gitStatusIndex, useGitStatus, watchDirectory } from '../core/fs-bridge'
import { registerWebview, webviewBack, webviewForward } from '../core/webview-bridge'
import FileList from './FileList'
import { prefetchPreview } from './FilePreview'
import { basename, pathSegments, urlSegments, toUrl } from '../core/location'
import { matchesQuery } from '../core/pinyin'
import { infoSummary } from '../core/info-column'
import FilePreview from './FilePreview'
import { GitDotFor, FileGlyph, glyphColor } from './views/IconView'
import { SplitIcon, XIcon } from './icons'
import { rowHeight } from '../core/metrics'
import { fileVisual } from '../core/file-visual'
import { LocationBar as LocationBarRow } from './LocationBar'
import SlotHost from './SlotHost'
import type { FileEntry, PaneState } from '../core/types'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { Tag } from '../state/tags'

/** DataTransfer key used for dragging entries between panes. */
export const DRAG_MIME = 'application/x-weave-path'

/** Row height must match `--wg-row-h` in app.css. */
/* 行高从 CSS 令牌读，不在 JS 里另存 —— 见 core/metrics.ts。 */
const ROW_H = rowHeight()
/** Directories larger than this render only the visible window. */
const VIRTUALIZE_ABOVE = 200
/** Extra rows kept above and below the viewport to avoid blank flashes. */
const OVERSCAN = 8

/** 不认识的类型才露扩展名；认识的（图片/代码/文档…）靠图标已经能认出来 */
function unknownExt(entry: { name: string; type: string }): string {
  return fileVisual(entry.name, entry.type).badge ?? ''
}

function formatSize(bytes?: number): string {
  if (bytes === undefined) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** True when a drag carries something this pane can accept. */
function hasDragPayload(data: DataTransfer): boolean {
  const types = Array.from(data.types)
  return types.includes(DRAG_MIME) || types.includes('text/uri-list') || types.includes('text/plain')
}

/** Pull the first http(s) URL out of a dragged text blob. */
function firstUrl(text: string): string | undefined {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (const line of lines) {
    if (/^https?:\/\//i.test(line)) return line
  }
  const inline = /https?:\/\/[^\s"']+/i.exec(text)
  return inline?.[0]
}

/**
 * 修改时间，按"离现在多远"给不同精度。
 *
 * 原来一律 `2026-12-12 01:05` —— 信息最全，但列表里每一行都重复着同样的
 * 年份和月日，真正有用的"几点改的"被挤到最右边还要横向扫。
 * Windows 资源管理器就是这么做的：今天只给时分，今年只给月日，
 * 更早才给年份。扫一眼就能分出"刚改过"和"去年的事"。
 */
function formatTime(ms?: number): string {
  if (!ms) return ''
  const date = new Date(ms)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`

  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return time

  if (date.getFullYear() === now.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}


/**
 * 悬停意图延迟。
 *
 * 原来 550ms —— 那是「防止划过就弹」的保守值，代价是每次预览都要等半秒多，
 * 手感明显比 Pulse 慢。180ms 足够区分「划过」和「想看」，延迟少三分之二。
 * 真正拖慢的还有读盘：预览结果现在有缓存，重复悬停是秒开。
 */
const HOVER_INTENT_MS = 180

/**
 * 滚动位置记忆：每个目录一份，只在本次会话内有效。
 *
 * 不持久化是有意的 —— 下次打开应用还停在上次滚到的地方，多数时候是骚扰。
 * 我们要的是"在目录之间来回时不丢位置"，不是"记住一切"。
 */
const scrollMemoryStore = new Map<string, number>()
const getScrollMemory = (): Map<string, number> => scrollMemoryStore

export function FilePane({ pane }: { pane: PaneState }) {
  const state = useStoreSnapshot()
  const path = pane.files?.path ?? ''
  const selected = pane.files?.selected ?? []
  const activePane = state.activePaneId === pane.id

  /* Tag dots.
   *
   * A row shows up to three labels it carries, so the list explains why a file
   * is worth opening without opening it. Resolving through a Map keeps this
   * O(1) per row instead of scanning every tag for every entry. */
  const tagsForEntry = useMemo(() => {
    const byId = new Map(state.tags.map((tag) => [tag.id, tag]))
    return (entryPath: string) =>
      (state.tagAssignments[entryPath] ?? [])
        .map((id) => byId.get(id))
        .filter((tag): tag is Tag => Boolean(tag))
  }, [state.tags, state.tagAssignments])

  // Listing is async: real disk over IPC in Electron, the mock in a browser.
  const [listing, setListing] = useState<FileEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [mocked, setMocked] = useState(false)

  /* Git 状态：当前目录的分支与逐文件色标（P2-3）。
   *
   * 挂在 fsRevision 上：文件操作之后 revision 变，色标跟着重查 —— 否则刚改过的
   * 文件还会带着旧状态停两秒。不是仓库 / 找不到 git 时索引为 null，行上不画任何
   * 色标；顶栏负责把"不是 Git 仓库"这句话说给用户。
   */
  const gitStatus = useGitStatus(path, state.fsRevision)
  const gitIndex = useMemo(() => gitStatusIndex(gitStatus), [gitStatus])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void listDirectory(path)
      .then((result) => {
        if (cancelled) return
        setListing(result.entries)
        setMocked(result.mocked)
        setLoadError(result.ok ? null : (result.error ?? '无法读取目录'))
      })
      .catch((error) => {
        if (!cancelled) setLoadError(String(error?.message ?? error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [path, state.fsRevision])

  /* 监听当前目录的外部改动。
   *
   * 缺了这段就会出现资源管理器那个经典毛病：别的程序建/删了文件，列表纹丝不动，
   * 用户以为操作没生效。目录被别人删掉时更糟 —— 界面会一直停在最后一次成功
   * 读到的内容上，把"不存在"显示成"空目录"。
   * 所以 'gone' 也要触发重读：读失败会走 loadError 分支，如实说"读不到"。 */
  useEffect(() => {
    if (!path) return
    return watchDirectory(path, () => store.refresh())
  }, [path])

  /* ---- search mode -------------------------------------------------------
   * A search result set replaces the listing in this pane. Keeping it as a
   * derived value means every downstream feature (selection, preview, virtual
   * scrolling) works on results without special cases.
   * ---------------------------------------------------------------------- */
  const search = state.searches[pane.id]
  const rawEntries = search ? search.results : listing

  /* 别名：显示用，真实路径不变。
   *
   * 别名只影响**这一行的显示** —— title、复制路径、拖拽、打开用的都还是
   * 真路径。这是别名和重命名的本质区别，也是它不破坏工程引用的原因。
   * 文件和文件夹都支持（Pulse 也是这么做的）。 */
  const aliasFor = (entry: FileEntry): string | null => state.aliases.aliases[entry.path] ?? null

  /* 目录内过滤（支持拼音）。
   *
   * 和整盘搜索是两件事：那个要扫磁盘，这个是"我眼前这个文件夹里有没有"。
   * Pulse 把拼音筛选列为招牌能力 —— 中文文件名用拼音找是普遍习惯，
   * 但屏幕上写的是汉字，纯子串匹配找不到「城市夜景」的 csyj。
   */
  const filterText = state.paneFilters[pane.id]
  const entries = useMemo(
    () => (filterText ? rawEntries.filter((entry) => matchesQuery(entry.name, filterText)) : rawEntries),
    [rawEntries, filterText],
  )

  /* 「信息」列：图片尺寸、拍摄参数等。
   *
   * 按需加载 —— 只在打开这一列时才读元信息。读元信息要解析文件头，
   * 每行都读一遍会让列表变慢，而大多数时候用户并不需要它。 */
  const showInfo = pane.files?.showInfoColumn === true
  const [infoSummaries, setInfoSummaries] = useState<Record<string, string>>({})

  useEffect(() => {
    if (!showInfo) return
    let cancelled = false
    const visible = entries.filter((entry) => entry.type === 'file')
    void (async () => {
      const loaded: Record<string, string> = {}
      for (const entry of visible) {
        if (cancelled) return
        const summary = await infoSummary(entry.path)
        if (cancelled) return
        if (summary) loaded[entry.path] = summary
        // 一次只等一个，避免一次读几百个文件把主进程压垮
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      if (!cancelled) setInfoSummaries(loaded)
    })()
    return () => {
      cancelled = true
    }
  }, [showInfo, entries])
  /* ---- virtual scrolling -------------------------------------------------
   * Large directories must not create one DOM node per entry. Above the
   * threshold only the visible window (plus overscan) is rendered, inside a
   * spacer of the full height so the scrollbar still reflects the real size.
   * Small directories keep the simple path: fewer moving parts, and the
   * existing end-to-end checks depend on every row being present.
   * ---------------------------------------------------------------------- */
  const scrollRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(600)

  /* 列表键盘：↑↓ 移动选择，Enter 打开。
   *
   * 详情视图这张列表是 Pane 自己渲染的（FileList 组件只负责其它视图），
   * 所以键盘必须在这边也接一遍 —— 否则默认视图里按 Enter 没有任何反应，
   * 用户会以为"回车打开文件夹"坏了。 */
  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (!entries.length) return
    const currentIndex = entries.findIndex((entry) => selected.includes(entry.path))

    if (event.key === 'Enter') {
      event.preventDefault()
      const target = entries[currentIndex >= 0 ? currentIndex : 0]
      if (!target) return
      if (target.type === 'directory') store.openPath(target.path, pane.id)
      else store.toggleSelection(target.path)
      return
    }

    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const step = event.key === 'ArrowDown' ? 1 : -1
    const nextIndex =
      currentIndex < 0
        ? step > 0
          ? 0
          : entries.length - 1
        : Math.min(entries.length - 1, Math.max(0, currentIndex + step))
    const next = entries[nextIndex]
    if (next) {
      store.clearSelection()
      store.toggleSelection(next.path)
    }
  }

  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const measure = () => setViewportH(element.clientHeight || 600)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  /* 每个目录记住自己的滚动位置。
   *
   * 不记的后果就是 Nextcloud 那个 issue 里说的："你从子目录返回上级，总是回到
   * 顶部，找不回刚才的位置"。对经常在深层目录之间来回的用户，这是每天都在付的
   * 代价。
   *
   * 用模块级 Map 而不是 store：这是纯视图状态，切标签页/重启就该丢，
   * 放 store 会把它写进持久化布局，反而变成陈旧数据。 */
  const scrollMemory = useRef<Map<string, number>>(getScrollMemory())

  /* 换目录：恢复该目录上次的偏移。
   *
   * 依赖里必须带 listing.length：刚从 A 切到 B 的那一刻，DOM 还是 A 的行数和高度，
   * 此时设 scrollTop 会被浏览器夹成 0（高度不够）。等 B 的行渲染出来再设一次才对。 */
  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const next = scrollMemory.current.get(path) ?? 0
    element.scrollTop = next
    setScrollTop(element.scrollTop)
  }, [path, listing.length])

  // 记住滚动：只写内存，不做持久化
  useEffect(() => {
    const element = scrollRef.current
    if (!element || !path) return
    const onScroll = () => {
      setScrollTop(element.scrollTop)
      scrollMemory.current.set(path, element.scrollTop)
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => element.removeEventListener('scroll', onScroll)
  }, [path])

  const virtual = entries.length > VIRTUALIZE_ABOVE
  const windowStart = virtual ? Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN) : 0
  const windowEnd = virtual
    ? Math.min(entries.length, Math.ceil((scrollTop + viewportH) / ROW_H) + OVERSCAN)
    : entries.length
  const visibleEntries = virtual ? entries.slice(windowStart, windowEnd) : entries

  // Hover preview: a short dwell before the card appears, and it follows the
  // pointer so it never covers the row being read.
  const [hover, setHover] = useState<{ name: string; path: string; x: number; y: number } | null>(null)
  const hoverTimer = useRef<number | null>(null)

  const clearHover = () => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
    hoverTimer.current = null
    setHover(null)
  }

  /* 离开行到移进卡片之间有一小段空隙，鼠标会「离开行」但还没「进入卡片」。
   * 立刻清卡的话卡片会闪一下就没，里面的按钮永远点不到。
   * 所以离开时先挂一个宽限定时器，指针进卡片就取消它。 */
  const hoverCloseTimer = useRef<number | null>(null)
  /** 卡片的 DOM，用来判断指针是不是其实落在卡片上。 */
  const hoverCardRef = useRef<HTMLDivElement | null>(null)
  const cancelCloseHover = () => {
    if (hoverCloseTimer.current !== null) {
      window.clearTimeout(hoverCloseTimer.current)
      hoverCloseTimer.current = null
    }
  }
  /**
   * 离开行时延迟关闭；但**指针落在卡片上就不关**。
   *
   * 卡片是绝对定位的浮层，某些行位置下它会盖住光标所在的那一行。这时行会收到
   * mouseleave，如果照常关闭，卡片消失 → 光标又落回行上 → 再打开，来回闪。
   * 判断指针坐标是否在卡片矩形内，比调整定位更可靠 —— 它把"盖住了"这种
   * 情况直接当成"用户正在读卡片"。
   */
  const scheduleCloseHover = (event?: { clientX: number; clientY: number }) => {
    const card = hoverCardRef.current
    if (event && card) {
      const rect = card.getBoundingClientRect()
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      if (inside) return
    }
    cancelCloseHover()
    hoverCloseTimer.current = window.setTimeout(() => {
      hoverCloseTimer.current = null
      clearHover()
    }, 220)
  }

  useEffect(() => () => clearHover(), [])

  // Drop target for the whole pane: a dropped link becomes a .url file here,
  // and an entry dragged from another pane (or a folder row) moves here.
  const [dropping, setDropping] = useState(false)

  const onDrop = (event: React.DragEvent) => {
    event.preventDefault()
    setDropping(false)

    const internalPath = event.dataTransfer.getData(DRAG_MIME)
    if (internalPath) {
      const target = droppingTargetPath(event, internalPath)
      if (target) return
      store.showToast('拖到目标文件夹上才会移动', 'warn')
      return
    }

    const text = event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain')
    if (!text) return

    const url = firstUrl(text)
    if (!url) {
      store.showToast('只支持拖入网址', 'warn')
      return
    }
    if (isElectron()) {
      // Real writes land in P1.4; the mock tree is browser-only.
      store.showToast('真实文件写入将在 P1.4 接入', 'warn')
      return
    }
    const created = createUrlShortcut(path, url)
    store.showToast(created ? `已创建 ${basename(created)}` : '无法在此创建')
    store.refresh()
  }

  /** Resolve a folder row under the pointer, so drops land where they point. */
  const droppingTargetPath = (event: React.DragEvent, sourcePath: string): string | undefined => {
    const element = document.elementFromPoint(event.clientX, event.clientY)
    const row = element?.closest('.filerow') as HTMLElement | null
    const targetPath = row?.dataset.path
    const targetType = row?.dataset.entryType
    if (!targetPath || targetType !== 'directory') return undefined
    if (targetPath === sourcePath) return undefined
    if (isElectron()) {
      store.showToast('真实文件移动将在 P1.4 接入', 'warn')
      return targetPath
    }

    const moved = moveEntry(sourcePath, targetPath)
    if (moved) {
      store.showToast(`已移动到 ${basename(targetPath)}`)
      store.refresh()
    }
    return targetPath
  }

  /* Non-detail views are rendered by FileList.
   *
   * The detail view keeps its own renderer on purpose: it owns drag-and-drop,
   * the hover preview and the virtual scroller, none of which FileList has.
   * Replacing it wholesale would trade working behaviour for uniformity. */
  const viewMode = pane.files?.viewMode ?? 'detail'
  if (viewMode !== 'detail') {
    return (
      <div className="pane__body">
        {loading && entries.length === 0 && <div className="empty">正在读取…</div>}
        {!loading && loadError && <div className="empty">无法读取：{loadError}</div>}
        {!loading && !loadError && (
          <FileList
            entries={entries}
            mode={viewMode}
            selected={selected}
            path={path}
            onSelect={(target, additive) => {
              store.setActivePane(pane.id)
              if (additive) store.toggleSelection(target)
              else {
                store.clearSelection()
                store.toggleSelection(target)
              }
            }}
            onOpen={(target) => {
              const entry = entries.find((item) => item.path === target)
              if (!entry) return
              if (entry.type === 'directory') store.openPath(target, pane.id)
              else store.toggleSelection(target)
            }}
          />
        )}
      </div>
    )
  }

  return (
    <>
      {/* 过滤条和列标题都放在滚动容器**外面**。
       *
       * 放里面试过一次，结果是每来回切一次目录、滚动位置就多出 22px（= 表头高度）——
       * 因为滚动容器的内容高度被表头撑大了，而"恢复上次偏移"是按 scrollTop 存的绝对值。
       * 表头本来也不该跟着内容滚，所以挪出来是既对又好：布局不受影响，
       * 滚动计算也回到"只有行"这个干净的前提。 */}
      {filterText !== undefined && (
        <div className="pane__filter">
          <input
            className="pane__filter-input"
            value={filterText ?? ''}
            autoFocus
            placeholder="过滤当前目录（支持拼音，如 sh）"
            onChange={(event) => store.setPaneFilter(pane.id, event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') store.clearPaneFilter(pane.id)
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          <span className="pane__filter-count">
            {entries.length} / {rawEntries.length}
          </span>
          <button
            className="iconbtn"
            title="关闭过滤"
            aria-label="关闭过滤"
            onClick={() => store.clearPaneFilter(pane.id)}
          >
            <XIcon size={13} />
          </button>
        </div>
      )}

      {/* 列标题。Windows 资源管理器的"名称 / 修改日期 / 大小"是它的骨架，
          没有这一行，列表看起来就像一堆没对齐的文本。 */}
      {entries.length > 0 && !loading && !loadError && (
        <div className="filelist__header" aria-hidden="true">
          <span className="filelist__header-name">名称</span>
          <span className="filelist__header-time">修改日期</span>
          <span className="filelist__header-size">大小</span>
        </div>
      )}

    <div
      className={`pane__body${dropping ? ' pane__body--dropping' : ''}`}
      ref={scrollRef}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      onDragOver={(event) => {
        if (!hasDragPayload(event.dataTransfer)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={onDrop}
    >
      <div
        className="filelist"
        ref={listRef}
        tabIndex={0}
        onKeyDown={onListKeyDown}
        style={virtual ? { height: entries.length * ROW_H, position: 'relative' } : undefined}
      >
        {loading && entries.length === 0 && <div className="empty">正在读取…</div>}
        {!loading && loadError && (
          <div className="empty" title={loadError}>
            无法读取：{loadError}
          </div>
        )}
        {!loading && !loadError && entries.length === 0 && (
          <div className="empty" style={{ flexDirection: 'column', gap: 6 }}>
            <div>（空目录）</div>
            {/* A slot host is only mounted while the directory really is empty,
                so an empty directory is the only state that shows a hint. */}
            <SlotHost name="pane.empty" slotProps={{ paneId: pane.id, folder: path }} />
          </div>
        )}
        {mocked && !loading && (
          <div className="pane__notice">原型数据（浏览器模式）</div>
        )}
        <div
          style={
            virtual
              ? { transform: `translateY(${windowStart * ROW_H}px)`, willChange: 'transform' }
              : undefined
          }
        >
        {visibleEntries.map((entry) => {
          const isSelected = selected.includes(entry.path)
          const previewable = entry.type === 'file' && !entry.url
          return (
            <div
              key={entry.path}
              data-path={entry.path}
              data-url={entry.url ?? ''}
              data-entry-type={entry.type}
              draggable
              className={`filerow${isSelected ? ' filerow--selected' : ''}${isSelected && activePane ? ' filerow--active' : ''}`}
              onDragStart={(event) => {
                event.dataTransfer.setData(DRAG_MIME, entry.path)
                event.dataTransfer.setData('text/plain', entry.path)
                event.dataTransfer.effectAllowed = 'move'
              }}
              onClick={(event) => {
                store.setActivePane(pane.id)
                // 点行就把焦点交给列表容器，键盘操作才有落点
                listRef.current?.focus({ preventScroll: true })
                if (event.ctrlKey || event.metaKey) store.toggleSelection(entry.path)
                else {
                  store.clearSelection()
                  store.toggleSelection(entry.path)
                }
              }}
              onDragOver={(event) => {
                // Only a folder row is a drop target; everything else lets the
                // event bubble to the pane, which knows what to do with it.
                if (entry.type !== 'directory') return
                if (!event.dataTransfer.types.includes(DRAG_MIME)) return
                event.preventDefault()
                event.stopPropagation()
                event.dataTransfer.dropEffect = 'move'
              }}
              onDrop={(event) => {
                if (entry.type !== 'directory') return
                const source = event.dataTransfer.getData(DRAG_MIME)
                if (!source) return
                event.preventDefault()
                event.stopPropagation()
                setDropping(false)
                if (source === entry.path) return
                if (isElectron()) {
                  store.showToast('真实文件移动将在 P1.4 接入', 'warn')
                  return
                }
                if (moveEntry(source, entry.path)) {
                  store.showToast(`已移动到 ${entry.name}`)
                  store.refresh()
                } else {
                  store.showToast('无法移动到那里', 'warn')
                }
              }}
              onDoubleClick={() => {
                store.setActivePane(pane.id)
                if (entry.type === 'directory') {
                  store.openPath(entry.path, pane.id)
                } else if (entry.url) {
                  // A .url entry opens as a website, in this very pane.
                  store.openWeb(entry.url, pane.id)
                } else {
                  store.showToast(`已选择 ${entry.name}`)
                }
              }}
              onMouseEnter={(event) => {
                if (!previewable) return

                /* 进入另一行时，必须把上一行挂的**关闭**定时器也取消。
                 *
                 * 漏这一步的表现是"预览一闪就没了"：离开第 A 行挂上 220ms 关闭
                 * 定时器 → 进入第 B 行只清了「打开」定时器 → 180ms 卡片打开、
                 * 220ms 关闭定时器又把它关掉，用户看到闪一下就消失。
                 * 鼠标从一行移到相邻一行是极常见的动作，所以这个 bug 几乎必现。 */
                cancelCloseHover()
                if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
                const name = entry.name
                const entryPath = entry.path
                // 一开始就预读：等卡片挂载时才读，感知延迟会变成「延迟 + 读盘」。
                prefetchPreview(entryPath, name)
                /* 预览卡锚定在「行」上，不跟着鼠标。
                 *
                 * 原来 onMouseMove 每帧重算 clientX/clientY，卡片就追着指针跑，
                 * 想读内容时它一直在动 —— 预览卡是给人读的，动就是错。
                 *
                 * 另一个必须守住的约束：**卡片不能盖住光标所在的那一行**。
                 * 卡片现在可交互（pointer-events: auto），一旦它压在光标下，
                 * 行会收到 mouseleave 把卡片关掉，光标又落回行上再打开 ——
                 * 来回抖，用户读不到，自动化也等不到稳定句柄。
                 * 所以默认放在行的**下方**，放不下才放到上方，绝不与行重叠。 */
                const rect = event.currentTarget.getBoundingClientRect()
                const CARD_W = 420
                const CARD_H = 240
                const GAP = 6
                const below = rect.bottom + GAP
                const above = rect.top - CARD_H - GAP
                const fitsBelow = below + CARD_H <= window.innerHeight - 8
                const y = fitsBelow ? below : Math.max(8, above)
                const x = Math.max(8, Math.min(rect.left + 28, window.innerWidth - CARD_W - 8))
                hoverTimer.current = window.setTimeout(() => {
                  setHover({ name, path: entryPath, x, y })
                }, HOVER_INTENT_MS)
              }}
              onMouseLeave={(event) => scheduleCloseHover({ clientX: event.clientX, clientY: event.clientY })}
              title={entry.path}
            >
              <span className="filerow__icon" style={{ color: glyphColor(entry) }}>
                <FileGlyph entry={entry} size={15} />
              </span>
              <GitDotFor index={gitIndex} path={entry.path} />
              <span className="filerow__name">
                {aliasFor(entry) ?? entry.name}
                {unknownExt(entry) && <span className="filerow__ext">{unknownExt(entry)}</span>}
              </span>
              {tagsForEntry(entry.path)
                .slice(0, 3)
                .map((tag) => (
                  <span
                    key={tag.id}
                    data-testid="row-tag"
                    data-tag-name={tag.name}
                    title={tag.name}
                    aria-hidden="true"
                    style={{
                      width: 5,
                      height: 5,
                      borderRadius: '50%',
                      background: tag.color,
                      flexShrink: 0,
                    }}
                  />
                ))}
              {entry.url && <span className="badge">网页</span>}
              <span className="filerow__time">{formatTime(entry.modified)}</span>
              <span className="filerow__size">
                {entry.type === 'directory' ? '' : formatSize(entry.size)}
              </span>
              {showInfo && (
                <span className="filerow__info" title={infoSummaries[entry.path] ?? ''}>
                  {infoSummaries[entry.path] ?? ''}
                </span>
              )}
            </div>
          )
        })}
        </div>
      </div>

      {hover && (
        <div
          className="hovercard"
          ref={hoverCardRef}
          style={{
            left: Math.min(hover.x, window.innerWidth - 440),
            top: Math.min(hover.y, window.innerHeight - 340),
          }}
          onMouseEnter={cancelCloseHover}
          onMouseLeave={(event) => scheduleCloseHover({ clientX: event.clientX, clientY: event.clientY })}
        >
          <div className="hovercard__head">
            <span className="hovercard__title">{hover.name}</span>
            {/* 预览卡里必须有「打开」：看到内容之后下一步就是打开它，
                让用户回到列表再双击是多余的一步。 */}
            <button
              className="iconbtn"
              title="打开"
              aria-label="打开"
              onClick={() => {
                clearHover()
                store.openPath(hover.path, pane.id)
              }}
            >
              打开
            </button>
          </div>
          <FilePreview name={hover.name} path={hover.path} compact onOpenWeb={(url) => store.openWeb(url)} />
          <SlotHost name="detailbar.sections" slotProps={{ paneId: pane.id, folder: path }} />
        </div>
      )}
    </div>
    </>
  )
}

export function WebPane({ pane }: { pane: PaneState }) {
  const url = pane.web?.url ?? ''
  const [failed, setFailed] = useState(false)
  const [failureReason, setFailureReason] = useState('')
  const hostRef = useRef<HTMLDivElement>(null)
  const webviewRef = useRef<HTMLElement | null>(null)
  const appliedUrlRef = useRef('')

  const electron = isElectron()

  /* ---- Electron: a real <webview> -------------------------------------
   * A webview is a separate document with its own Chromium history and session
   * partition. That is what lets the same page be both what the user sees and
   * what the agent drives over CDP (proven in P0.1).
   *
   * It cannot be rendered from JSX in this setup, so the element is created
   * imperatively and mounted into a host div.
   * -------------------------------------------------------------------- */
  useEffect(() => {
    if (!electron) return
    const host = hostRef.current
    if (!host) return

    const element = document.createElement('webview') as HTMLElement & Record<string, unknown>
    element.setAttribute('partition', 'persist:weave')
    element.setAttribute('allowpopups', 'false')
    element.setAttribute('src', url)
    element.className = 'webpane__frame'
    appliedUrlRef.current = url
    host.replaceChildren(element)
    webviewRef.current = element
    const dispose = registerWebview(pane.id, element as never)

    const sync = () => {
      const current = typeof element.getURL === 'function' ? (element.getURL as () => string)() : url
      const title = (element as unknown as { getTitle?: () => string }).getTitle?.() ?? ''
      if (current) store.syncWebLocation(pane.id, current, title || undefined)
    }

    const onNavigate = () => {
      setFailed(false)
      sync()
    }
    const onTitle = (event: Event) => {
      const title = (event as unknown as { title?: string }).title
      const current = typeof element.getURL === 'function' ? (element.getURL as () => string)() : url
      if (current) store.syncWebLocation(pane.id, current, title)
    }
    const onFail = (event: Event) => {
      const detail = event as unknown as { errorDescription?: string; isMainFrame?: boolean }
      if (detail.isMainFrame === false) return
      setFailureReason(detail.errorDescription ?? '加载失败')
      setFailed(true)
    }
    // Hand the guest's webContents id to the main-process driver so the agent
    // can act on this exact page.
    const onReady = () => {
      try {
        const guestId = (element as unknown as { getWebContentsId?: () => number }).getWebContentsId?.()
        if (guestId) void window.weave?.browser?.registerPane(pane.id, guestId)
      } catch {
        /* guest not attached yet */
      }
      sync()
    }

    element.addEventListener('did-navigate', onNavigate)
    element.addEventListener('did-navigate-in-page', onNavigate)
    element.addEventListener('page-title-updated', onTitle)
    element.addEventListener('did-fail-load', onFail)
    element.addEventListener('dom-ready', onReady)

    return () => {
      element.removeEventListener('did-navigate', onNavigate)
      element.removeEventListener('did-navigate-in-page', onNavigate)
      element.removeEventListener('page-title-updated', onTitle)
      element.removeEventListener('did-fail-load', onFail)
      element.removeEventListener('dom-ready', onReady)
      void window.weave?.browser?.unregisterPane(pane.id)
      dispose()
      webviewRef.current = null
      host.replaceChildren()
    }
    // The element is created once per pane; URL changes are applied below so the
    // page is not torn down on every navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [electron, pane.id])

  // Apply URL changes that came from the store (address bar, .url open, agent).
  useEffect(() => {
    if (!electron) return
    const element = webviewRef.current as (HTMLElement & { loadURL?: (u: string) => void }) | null
    if (!element || typeof element.loadURL !== 'function') return
    if (!url || appliedUrlRef.current === url) return
    appliedUrlRef.current = url
    try {
      // loadURL returns a promise that rejects with ERR_ABORTED when a newer
      // navigation supersedes it; that is expected, not a failure.
      const pending = (element as unknown as { loadURL: (u: string) => Promise<void> }).loadURL(url)
      void Promise.resolve(pending).catch(() => {})
    } catch {
      /* the guest may not be ready yet; did-navigate will sync once it is */
    }
  }, [electron, url])

  if (!url) {
    return (
      <div className="pane__body">
        <div className="webpane__placeholder">
          <div style={{ fontSize: 28 }}>🌐</div>
          <div>在地址栏输入网址，或在文件夹里双击 .url 文件</div>
        </div>
      </div>
    )
  }

  return (
    <div className="pane__body">
      <div className="webpane">
        {failed ? (
          <div className="webpane__placeholder">
            <div style={{ fontSize: 28 }}>⚠️</div>
            <div>{electron ? '页面加载失败' : '该站点拒绝在 iframe 中嵌入'}</div>
            {failureReason && <div className="hint">{failureReason}</div>}
            <div className="webpane__url">{url}</div>
            <button
              className="iconbtn iconbtn--accent"
              onClick={() => {
                setFailed(false)
                const element = webviewRef.current as (HTMLElement & { reload?: () => void }) | null
                element?.reload?.()
              }}
            >
              重试
            </button>
          </div>
        ) : electron ? (
          <div className="webpane__host" ref={hostRef} />
        ) : (
          <iframe
            className="webpane__frame"
            src={url}
            title={pane.web?.title ?? url}
            sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>
  )
}

/**
 * The pane's toolbar row, plus the slot actions that belong to it.
 *
 * `LocationBar.tsx` renders the row itself and is outside this change, so the
 * actions host is mounted as the row's next sibling rather than inside it: the
 * fragment keeps `.location` a direct child of `.pane`, which is what the row's
 * flex sizing and the location-bar checks depend on. Web panes get the plain
 * row — the actions here are folder actions (indexing), so a web pane has none.
 *
 * The address bar and its search pipeline are large enough to own a file;
 * re-exported from here so the pane grid keeps importing everything pane-shaped
 * from one module.
 */
export function LocationBar({ pane }: { pane: PaneState }) {
  /* 顶部只有一行。
   *
   * 原来是三层：标签栏 → pane 头部（名字/切换/分栏/关闭）→ 地址栏 →（文件窗格
   * 还有第四层：建索引按钮）。太占高度，而且这些控件本来就在回答同一个问题
   * ——「我在哪、我能干什么」。所以压成一行：地址栏吃掉剩余宽度，动作在右端。
   *
   * 动作按钮用图标不写文字：一行里塞不下文字，而它们都有 title 与 aria-label。
   */
  return (
    <div className="pane__topbar">
      <LocationBarRow pane={pane} />
      {pane.kind === 'files' && (
        <SlotHost
          name="pane.toolbar.actions"
          slotProps={{ paneId: pane.id, folder: pane.files?.path }}
          style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}
        />
      )}
      <div className="pane__actions">
        {/* 文件夹/网站切换已经在地址栏那一侧（LocationBar 自带的按钮），
            这里不再重复放一个 —— 一行里两个一样的地球图标是纯噪音。 */}
        <button
          className="iconbtn"
          title="分栏"
          aria-label="分栏"
          onClick={() => {
            store.setActivePane(pane.id)
            store.splitPane()
          }}
        >
          <SplitIcon />
        </button>
        <button
          className="iconbtn"
          title="关闭窗格"
          aria-label="关闭窗格"
          disabled={store.getSnapshot().panes.length <= 1}
          onClick={() => store.closePane(pane.id)}
        >
          <XIcon />
        </button>
      </div>
    </div>
  )
}

export { runSearch } from './LocationBar'
