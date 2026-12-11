import { useEffect, useMemo, useRef, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { groupHits, search, type QuickHit } from '../core/quick-search'

/**
 * 全局快速搜索。
 *
 * Pulse 的描述：
 *   "全局快速搜索：启用后按 Alt+Space 或连按两次 Ctrl 呼出，
 *    查找文件、常用目录和开始菜单应用；可预览、多选、复制和加入暂存盘。"
 *   "快速搜索中按 Shift+Enter，将关键词、范围和筛选一起带入主界面，
 *    不必重新搜索。"
 *
 * 这里做的是那个"覆盖层"——不打断当前工作：呼出、输入、选中、回车。
 * 不做多选和暂存盘（那是另一层交互，先把最常用的路径跑通）。
 */
export default function QuickSearch() {
  const state = useStoreSnapshot()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [apps, setApps] = useState<Array<{ name: string; command: string }>>([])
  const [files, setFiles] = useState<Array<{ path: string; name: string; directory?: string }>>([])
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const open = state.quickSearchOpen

  /* 常用目录：收藏夹 + 工作区里的目录。它们是用户明确标记过的，优先级最高。 */
  const bookmarks = useMemo(
    () =>
      state.bookmarks.map((bookmark) => {
        /* 收窄后取值 —— Location 是联合类型，直接读 .path/.url 会是类型错误。 */
        const location = bookmark.location
        return {
          id: bookmark.id,
          label: bookmark.label,
          location:
            location.kind === 'web'
              ? { kind: 'web' as const, url: location.url }
              : { kind: 'file' as const, path: location.path },
        }
      }),
    [state.bookmarks],
  )

  /* 索引过的目录：只有建过索引的才参与全局文件搜索。 */
  const indexedFolders = useMemo(
    () => state.panes.map((pane) => pane.files?.path).filter((folder): folder is string => Boolean(folder)),
    [state.panes],
  )

  const hits = useMemo(() => search(query, { bookmarks, files, apps, limit: 20 }), [query, bookmarks, files, apps])
  const groups = useMemo(() => groupHits(hits), [hits])

  /* 输入就查：本地查（收藏 + 已缓存的结果）立刻出，主进程的结果异步补上。 */
  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    setIndex(0)
  }, [open])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    const text = query.trim()
    if (!text) {
      setApps([])
      setFiles([])
      return
    }
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const bridge = (window as never as { weave?: { quick?: { search?: (request: unknown) => Promise<{ apps: Array<{ name: string; command: string }>; files: Array<{ path: string; name: string; directory?: string }> }> } } }).weave
          if (!bridge?.quick?.search) return
          const result = await bridge.quick.search({ query: text, folders: indexedFolders })
          if (cancelled) return
          setApps(result.apps ?? [])
          setFiles(result.files ?? [])
        } catch {
          /* 查不到就只显示本地结果 */
        }
      })()
    }, 180)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query, open, indexedFolders])

  useEffect(() => {
    setIndex(0)
  }, [query, apps, files])

  const activate = (hit: QuickHit | undefined, carryOver: boolean) => {
    if (!hit) return
    store.setQuickSearch(false)
    if (carryOver) {
      /* Shift+Enter：把关键词与范围带进主窗格，不重新搜一遍。 */
      store.setPaneFilter(store.activePane().id, query.trim())
      if (hit.kind === 'file') store.openPath(hit.target)
      return
    }
    if (hit.kind === 'bookmark' || hit.kind === 'file') {
      store.openPath(hit.target)
      return
    }
    if (hit.kind === 'app' && hit.command) {
      const bridge = (window as never as { weave?: { quick?: { launch?: (command: string) => void } } }).weave
      bridge?.quick?.launch?.(hit.command)
    }
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      store.setQuickSearch(false)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setIndex((current) => Math.min(Math.max(current + step, 0), Math.max(hits.length - 1, 0)))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      activate(hits[index], event.shiftKey)
    }
  }

  /* 选中项滚动进视野 */
  useEffect(() => {
    const list = listRef.current
    const item = list?.querySelector(`[data-quick-index="${index}"]`)
    item?.scrollIntoView({ block: 'nearest' })
  }, [index])

  if (!open) return null

  let flat = 0
  return (
    <div className="quicksearch" role="dialog" aria-label="全局快速搜索">
      <div className="quicksearch__scrim" onClick={() => store.setQuickSearch(false)} />
      <div className="quicksearch__panel">
        <input
          ref={inputRef}
          className="quicksearch__input"
          value={query}
          placeholder="搜索文件、常用目录和应用…"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          aria-label="全局搜索"
        />
        <div className="quicksearch__results" ref={listRef}>
          {groups.length === 0 && query.trim() && <div className="quicksearch__empty">没有匹配的结果</div>}
          {groups.map((group) => (
            <div key={group.kind} className="quicksearch__group">
              <div className="quicksearch__group-label">{group.label}</div>
              {group.hits.map((hit) => {
                const current = flat
                flat += 1
                return (
                  <div
                    key={`${hit.kind}:${hit.target}`}
                    data-quick-index={current}
                    className={`quicksearch__hit${current === index ? ' quicksearch__hit--active' : ''}`}
                    onMouseEnter={() => setIndex(current)}
                    onClick={() => activate(hit, false)}
                    onDoubleClick={() => activate(hit, true)}
                  >
                    <span className="quicksearch__hit-title">{hit.title}</span>
                    {hit.subtitle && <span className="quicksearch__hit-sub">{hit.subtitle}</span>}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
        <div className="quicksearch__footer">
          <span>↑↓ 选择</span>
          <span>Enter 打开</span>
          <span>Shift+Enter 带条件进主界面</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  )
}
