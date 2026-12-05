import { useEffect, useMemo, useRef, useState } from 'react'
import { store, useStoreSnapshot, searchUrlFor } from '../state/store'
import { createUrlShortcut, moveEntry } from '../mock/fs'
import { isElectron, listDirectory } from '../core/fs-bridge'
import { registerWebview, webviewBack, webviewForward } from '../core/webview-bridge'
import { basename, pathSegments, urlSegments, toUrl } from '../core/location'
import FilePreview from './FilePreview'
import type { FileEntry, PaneState } from '../core/types'

/** DataTransfer key used for dragging entries between panes. */
export const DRAG_MIME = 'application/x-weave-path'

/** Row height must match `--wg-row-h` in app.css. */
const ROW_H = 26
/** Directories larger than this render only the visible window. */
const VIRTUALIZE_ABOVE = 200
/** Extra rows kept above and below the viewport to avoid blank flashes. */
const OVERSCAN = 8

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

function formatTime(ms?: number): string {
  if (!ms) return ''
  const date = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function iconFor(name: string, type: string): string {
  if (type === 'directory') return '📁'
  if (/\.url$|\.webloc$/i.test(name)) return '🌐'
  if (/\.(md|markdown)$/i.test(name)) return '📝'
  if (/\.(csv|tsv|xlsx?|json)$/i.test(name)) return '📊'
  if (/\.(jpg|jpeg|png|gif|webp|svg|avif)$/i.test(name)) return '🖼️'
  if (/\.(mp4|mov|webm)$/i.test(name)) return '🎬'
  if (/\.(zip|7z|rar)$/i.test(name)) return '🗜️'
  return '📄'
}

export function FilePane({ pane }: { pane: PaneState }) {
  const state = useStoreSnapshot()
  const path = pane.files?.path ?? ''
  const selected = pane.files?.selected ?? []
  const activePane = state.activePaneId === pane.id

  // Listing is async: real disk over IPC in Electron, the mock in a browser.
  const [listing, setListing] = useState<FileEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [mocked, setMocked] = useState(false)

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

  /* ---- search mode -------------------------------------------------------
   * A search result set replaces the listing in this pane. Keeping it as a
   * derived value means every downstream feature (selection, preview, virtual
   * scrolling) works on results without special cases.
   * ---------------------------------------------------------------------- */
  const search = state.searches[pane.id]
  const entries = search ? search.results : listing
  /* ---- virtual scrolling -------------------------------------------------
   * Large directories must not create one DOM node per entry. Above the
   * threshold only the visible window (plus overscan) is rendered, inside a
   * spacer of the full height so the scrollbar still reflects the real size.
   * Small directories keep the simple path: fewer moving parts, and the
   * existing end-to-end checks depend on every row being present.
   * ---------------------------------------------------------------------- */
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(600)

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

  // A new directory starts at the top; stale offsets would window the wrong rows.
  useEffect(() => {
    setScrollTop(0)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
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

  return (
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
      <div className="filelist" style={virtual ? { height: entries.length * ROW_H, position: 'relative' } : undefined}>
        {loading && entries.length === 0 && <div className="empty">正在读取…</div>}
        {!loading && loadError && (
          <div className="empty" title={loadError}>
            无法读取：{loadError}
          </div>
        )}
        {!loading && !loadError && entries.length === 0 && <div className="empty">（空目录）</div>}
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
                if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
                const name = entry.name
                const entryPath = entry.path
                hoverTimer.current = window.setTimeout(() => {
                  setHover({ name, path: entryPath, x: event.clientX + 16, y: event.clientY + 12 })
                }, 550)
              }}
              onMouseMove={(event) => {
                if (hover) {
                  setHover({ name: hover.name, path: hover.path, x: event.clientX + 16, y: event.clientY + 12 })
                }
              }}
              onMouseLeave={clearHover}
              title={entry.path}
            >
              <span className="filerow__icon">{iconFor(entry.name, entry.type)}</span>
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

      {hover && (
        <div
          className="hovercard"
          style={{
            left: Math.min(hover.x, window.innerWidth - 440),
            top: Math.min(hover.y, window.innerHeight - 340),
          }}
        >
          <div className="hovercard__title">{hover.name}</div>
          <FilePreview name={hover.name} path={hover.path} compact onOpenWeb={(url) => store.openWeb(url)} />
        </div>
      )}
    </div>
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
      const pending = (element as { loadURL: (u: string) => Promise<void> }).loadURL(url)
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
 * The address bar.
 *
 * Always an editable field, like a browser's: the current path or URL is the
 * value, and typing replaces it. It accepts three kinds of input and decides
 * what was meant, rather than making the user pick a mode first:
 *
 *   C:\Users\me            an existing path
 *   example.com            a website
 *   年度报告               a search (files first, then the web)
 */
export function LocationBar({ pane }: { pane: PaneState }) {
  const state = useStoreSnapshot()
  const current = pane.kind === 'web' ? pane.web?.url ?? '' : pane.files?.path ?? ''
  const [draft, setDraft] = useState(current)
  const [focused, setFocused] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  // Keep the field in step with navigation while the user is not typing in it.
  useEffect(() => {
    if (!focused) setDraft(current)
  }, [current, focused])

  const isUrl = /^https?:\/\//i.test(draft.trim())
  const isHost = /^([a-z0-9-]+\.)+[a-z]{2,}(\/|$)/i.test(draft.trim())
  const isPathLike =
    /^[a-zA-Z]:[\\/]/.test(draft.trim()) ||
    /^[\\/]/.test(draft.trim()) ||
    /^\.{1,2}[\\/]/.test(draft.trim())
  const pending = draft.trim() && draft.trim() !== current
  const willSearch = pending && !isUrl && !isHost && !isPathLike

  const commit = (forceSearch = false) => {
    const text = draft.trim()
    if (!text) {
      setDraft(current)
      inputRef.current?.blur()
      return
    }

    if (!forceSearch && (isUrl || isHost)) {
      store.openWeb(isUrl ? text : `https://${text}`, pane.id)
      inputRef.current?.blur()
      return
    }

    if (!forceSearch && (isPathLike || /^[a-zA-Z]:$/.test(text))) {
      store.openPath(text.replace(/\//g, '\\'), pane.id)
      inputRef.current?.blur()
      return
    }

    // Not a path or an address: search.
    if (pane.kind === 'files') {
      const root = pane.files?.path ?? ''
      if (root) void runSearch(pane.id, root, text)
    } else {
      const url = searchUrlFor(state.searchEngine, state.searchEngineUrl, text)
      store.openWeb(url, pane.id)
    }
    inputRef.current?.blur()
  }

  return (
    <div className="location">
      <button
        className="iconbtn"
        title="后退 (Ctrl+←)"
        onClick={() => {
          if (pane.kind === 'web' && isElectron() && webviewBack(pane.id)) return
          store.navigateHistory(-1)
        }}
      >
        ←
      </button>
      <button
        className="iconbtn"
        title="前进 (Ctrl+→)"
        onClick={() => {
          if (pane.kind === 'web' && isElectron() && webviewForward(pane.id)) return
          store.navigateHistory(1)
        }}
      >
        →
      </button>
      <button
        className="iconbtn"
        title="在文件夹与网站之间切换 (Ctrl+Tab)"
        onClick={() => store.togglePaneMode()}
      >
        {pane.kind === 'files' ? '🌐' : '📁'}
      </button>

      <div className={`location__field${focused ? ' location__field--focus' : ''}`}>
        <span className="location__icon">{pane.kind === 'web' ? '🌐' : '📁'}</span>
        <input
          ref={inputRef}
          className="location__input"
          value={draft}
          spellCheck={false}
          placeholder={
            pane.kind === 'web'
              ? '输入网址，或搜索词'
              : '输入路径，或搜索文件名（回车搜索）'
          }
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => {
            setFocused(true)
            e.target.select()
          }}
          onBlur={() => {
            setFocused(false)
            setDraft(current)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setDraft(current)
              inputRef.current?.blur()
            }
          }}
        />
        {willSearch && (
          <button
            className="location__hint"
            title="搜索这个名称"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => commit(true)}
          >
            ⏎ 搜索
          </button>
        )}
      </div>

      {pane.kind === 'files' && state.searches[pane.id] && (
        <button
          className="iconbtn"
          title="退出搜索结果"
          onClick={() => {
            store.setPaneSearch(pane.id, null)
            store.refresh()
          }}
        >
          ✕
        </button>
      )}
    </div>
  )
}

/** Start a file search and stream its hits into the store. */
export async function runSearch(paneId: string, root: string, query: string): Promise<void> {
  const id = `search-${paneId}-${Date.now()}`
  store.setPaneSearch(paneId, {
    query,
    root,
    results: [],
    running: true,
    done: false,
    total: 0,
  })

  const bridge = window.weave?.search
  if (!bridge) {
    // Browser prototype: filter the mock listing instead of walking a disk.
    const entries = listDirectory(root).filter((entry) =>
      entry.name.toLowerCase().includes(query.toLowerCase()),
    )
    store.setPaneSearch(paneId, {
      query,
      root,
      results: entries,
      running: false,
      done: true,
      total: entries.length,
      reason: 'mock',
    })
    return
  }

  const buffer: FileEntry[] = []
  let flushTimer = 0
  const flush = () => {
    if (!buffer.length) return
    store.appendSearchHits(paneId, buffer.splice(0, buffer.length))
  }

  const offHit = bridge.onHit((payload) => {
    if (payload?.id !== id || !payload.entry) return
    buffer.push({
      name: payload.entry.name,
      path: payload.entry.path,
      type: payload.entry.type === 'directory' ? 'directory' : 'file',
      parent: payload.entry.parent,
    })
    // Coalesce so a fast walk does not re-render per file.
    if (!flushTimer) {
      flushTimer = window.setTimeout(() => {
        flushTimer = 0
        flush()
      }, 80)
    }
  })

  const offDone = bridge.onDone((summary) => {
    if (summary?.id !== id) return
    flush()
    const current = store.getSnapshot().searches[paneId]
    if (current) {
      store.setPaneSearch(paneId, {
        ...current,
        running: false,
        done: true,
        total: summary.total ?? current.results.length,
        reason: summary.reason,
      })
    }
    offHit()
    offDone()
  })

  await bridge.start({ id, root, query })
}