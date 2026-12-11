import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { store, useStoreSnapshot, searchUrlFor } from '../state/store'
import { resolveAliasPath } from '../state/aliases'
import { isElectron } from '../core/fs-bridge'
import { webviewBack, webviewForward } from '../core/webview-bridge'
import { listDirectory as listMockDirectory } from '../mock/fs'
import type { FileEntry, PaneState } from '../core/types'

/**
 * The address bar of one pane.
 *
 * It is a permanently visible, editable field — never a breadcrumb plus a
 * pencil. The user types into it the same way they would in a browser:
 *
 *   C:\Users\me            an existing path          -> navigate
 *   \\server\share         a UNC path                -> navigate
 *   /home/me               a POSIX path              -> navigate
 *   https://example.com    an explicit address       -> open the site
 *   example.com            a bare hostname           -> open the site
 *   年度报告               anything else             -> search
 *
 * The kind is decided from what was typed, so the user never has to pick a
 * mode first. Escape puts the current location back, Enter commits, and
 * leaving the field restores it.
 */

export type LocationIntent = 'path' | 'url' | 'search'

/**
 * Top-level domains accepted for a bare hostname.
 *
 * A hostname heuristic without a TLD gate would turn `report.docx` into the
 * website "report.docx" instead of searching for it, so only real TLDs count
 * as a website without an explicit scheme.
 */
const TOP_LEVEL_DOMAINS = new Set(
  (
    'com org net cn io ai dev app co me info biz xyz top cc tv site online shop tech cloud ' +
    'live page run sh ly to gg fm wiki blog news media design studio art store work life ' +
    'world space fun vip club pro plus host link click download stream pw la im it de uk ' +
    'jp kr fr ru au ca in hk tw sg ch nl se no fi dk pl cz at be es pt gr tr br mx ar cl ' +
    'za eg sa ae il vn th my id ph nz ie lu'
  ).split(' '),
)

/** Decide what a typed value means. Path first, then URL, then search. */
export function classifyLocationInput(raw: string): LocationIntent {
  const text = raw.trim()
  if (!text) return 'search'

  // 1. Filesystem paths. These win before any hostname lookalike: `c:/notes`
  //    and `\\server\share` must never be read as websites.
  if (/^[a-zA-Z]:[\\/]/.test(text) || /^[a-zA-Z]:$/.test(text)) return 'path'
  if (/^\\\\/.test(text)) return 'path'
  if (text.startsWith('/') || text === '~' || /^~[\\/]/.test(text)) return 'path'
  if (text.includes('\\')) return 'path'

  // 2. An explicit address.
  if (/^https?:\/\//i.test(text)) return 'url'

  // 3. A bare hostname: localhost, a dotted quad, or a known TLD.
  const hostPart = text.split(/[/?#]/)[0].toLowerCase()
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?$/.test(hostPart)) return 'url'
  const host = /^((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z]{2,}))(?::\d+)?$/.exec(hostPart)
  if (host && TOP_LEVEL_DOMAINS.has(host[2])) return 'url'

  // 4. Everything else is a search term.
  return 'search'
}

/** Add the scheme a bare hostname was typed without. */
function normalizeAddress(text: string): string {
  return /^https?:\/\//i.test(text) ? text : `https://${text}`
}

/* ---------------------------------------------------------------------------
 * Inline icons
 *
 * The shell sets its own icon language; emoji in buttons read as placeholder
 * art and render differently per platform, so the address bar draws its own.
 * ------------------------------------------------------------------------- */

function Icon({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

function IconBack() {
  return (
    <Icon>
      <path d="M10 3.5 5.5 8 10 12.5" />
    </Icon>
  )
}

function IconForward() {
  return (
    <Icon>
      <path d="M6 3.5 10.5 8 6 12.5" />
    </Icon>
  )
}

function IconGlobe() {
  return (
    <Icon>
      <circle cx="8" cy="8" r="5.4" />
      <path d="M2.6 8h10.8" />
      <path d="M8 2.6c1.8 2 1.8 8.8 0 10.8" />
      <path d="M8 2.6c-1.8 2-1.8 8.8 0 10.8" />
    </Icon>
  )
}

function IconFolder() {
  return (
    <Icon>
      <path d="M2.4 4.2a1 1 0 0 1 1-1h2.9l1.3 1.6h5a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1h-9.2a1 1 0 0 1-1-1z" />
    </Icon>
  )
}

function IconSearch() {
  return (
    <Icon>
      <circle cx="7.2" cy="7.2" r="4" />
      <path d="M10.3 10.3 13.6 13.6" />
    </Icon>
  )
}

function IconClose() {  return (
    <Icon>
      <path d="M4.5 4.5l7 7" />
      <path d="M11.5 4.5l-7 7" />
    </Icon>
  )
}

/* ---------------------------------------------------------------------------
 * Search bridge
 *
 * The preload surface is typed loosely in fs-bridge.ts, which this file must
 * not change, so the narrow search shape is declared here.
 * ------------------------------------------------------------------------- */

interface SearchHitPayload {
  id: string
  entry?: { name: string; path: string; type?: string; parent?: string }
}

interface SearchDonePayload {
  id: string
  total?: number
  cancelled?: boolean
  reason?: string
}

interface SearchService {
  start(request: { id: string; root: string; query: string }): Promise<{ ok: boolean; error?: string }>
  cancel(id: string): Promise<boolean>
  onHit(handler: (payload: SearchHitPayload) => void): () => void
  onDone(handler: (payload: SearchDonePayload) => void): () => void
}

function searchService(): SearchService | undefined {
  const bridge = (window as unknown as { weave?: { search?: SearchService } }).weave
  return bridge?.search
}

/** The search currently walking a pane, so a second Enter can stop the first. */
const runningSearches = new Map<string, { id: string; stop: (reason?: string) => void }>()

/** Stop the search in one pane. Returns whether one was running. */
export function cancelSearch(paneId: string, reason = 'cancelled'): boolean {
  const active = runningSearches.get(paneId)
  if (!active) return false
  runningSearches.delete(paneId)
  active.stop(reason)
  return true
}

/**
 * Search a directory tree and stream hits into the pane's store slot.
 *
 * Hits are buffered and flushed on a timer so a fast walk does not re-render
 * per file; the result set is coalesced rather than replaced.
 */
export async function runSearch(paneId: string, root: string, query: string): Promise<void> {
  const text = query.trim()
  if (!text || !root) return

  // One result set per pane: a new search supersedes the previous one.
  cancelSearch(paneId, 'superseded')

  const id = `search-${paneId}-${Date.now()}`
  store.setPaneSearch(paneId, { query: text, root, results: [], running: true, done: false, total: 0 })

  const service = searchService()
  if (!service) {
    // Browser prototype: filter the mock listing instead of walking a disk.
    const entries = listMockDirectory(root).filter((entry) =>
      entry.name.toLowerCase().includes(text.toLowerCase()),
    )
    store.setPaneSearch(paneId, {
      query: text,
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
  let settled = false

  const flush = () => {
    if (!buffer.length) return
    store.appendSearchHits(paneId, buffer.splice(0, buffer.length))
  }

  const settle = (patch: { total?: number; reason?: string }) => {
    if (settled) return
    settled = true
    if (flushTimer) {
      window.clearTimeout(flushTimer)
      flushTimer = 0
    }
    flush()
    const current = store.getSnapshot().searches[paneId]
    if (current) {
      store.setPaneSearch(paneId, {
        ...current,
        running: false,
        done: true,
        total: patch.total ?? current.results.length,
        reason: patch.reason ?? current.reason,
      })
    }
    offHit()
    offDone()
    if (runningSearches.get(paneId)?.id === id) runningSearches.delete(paneId)
  }

  const offHit = service.onHit((payload) => {
    if (payload?.id !== id || !payload.entry) return
    buffer.push({
      name: payload.entry.name,
      path: payload.entry.path,
      type: payload.entry.type === 'directory' ? 'directory' : 'file',
      parent: payload.entry.parent,
    })
    // Coalesce so a fast walk does not re-render for every file.
    if (!flushTimer) {
      flushTimer = window.setTimeout(() => {
        flushTimer = 0
        flush()
      }, 80)
    }
  })

  const offDone = service.onDone((summary) => {
    if (summary?.id !== id) return
    settle({ total: summary.total, reason: summary.reason })
  })

  runningSearches.set(paneId, {
    id,
    stop: (reason = 'cancelled') => {
      // A cancelled walk may not emit a done event, so end the progress state
      // locally; partial results stay visible.
      void service.cancel?.(id).catch(() => {})
      settle({ reason })
    },
  })

  try {
    await service.start({ id, root, query: text })
  } catch (error) {
    settle({ reason: 'error' })
    store.showToast(`搜索启动失败：${String((error as Error)?.message ?? error)}`, 'warn')
  }
}

export function LocationBar({ pane }: { pane: PaneState }) {
  const state = useStoreSnapshot()
  const current = pane.kind === 'web' ? pane.web?.url ?? '' : pane.files?.path ?? ''
  const [draft, setDraft] = useState(current)
  const [focused, setFocused] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const search = state.searches[pane.id]

  // Keep the field in step with navigation while the user is not typing in it.
  useEffect(() => {
    if (!focused) setDraft(current)
  }, [current, focused])

  const intent = classifyLocationInput(draft)
  const pending = draft.trim() !== '' && draft.trim() !== current
  const willSearch = pending && intent === 'search'

  const blur = () => inputRef.current?.blur()

  const commit = (forceSearch = false) => {
    const text = draft.trim()
    if (!text) {
      setDraft(current)
      blur()
      return
    }

    const resolved: LocationIntent = forceSearch ? 'search' : classifyLocationInput(text)

    if (resolved === 'path') {
      // A path means "show this directory", so any search result set goes away.
      cancelSearch(pane.id, 'navigated')
      store.setPaneSearch(pane.id, null)
      /* 别名导航：先试「别名\子目录」这种写法。
       *
       * Pulse 的做法是"地址栏支持别名导航"。别名只是显示层的东西，但导航
       * 用它更方便 —— 所以这里把它解成真实路径再走 openPath，
       * 之后的一切操作仍然拿真路径。 */
      const aliased = resolveAliasPath(state.aliases, text.replace(/\//g, '\\'))
      store.openPath(aliased ?? text.replace(/\//g, '\\'), pane.id)
      blur()
      return
    }

    if (resolved === 'url') {
      store.openWeb(normalizeAddress(text), pane.id)
      blur()
      return
    }

    // Not a path and not an address: search.
    if (pane.kind === 'files') {
      const root = pane.files?.path ?? ''
      if (root) void runSearch(pane.id, root, text)
    } else {
      store.openWeb(searchUrlFor(state.searchEngine, state.searchEngineUrl, text), pane.id)
    }
    blur()
  }

  return (
    <div className="location">
      <button
        className="iconbtn"
        type="button"
        title="后退 (Ctrl+←)"
        aria-label="后退"
        onClick={() => {
          if (pane.kind === 'web' && isElectron() && webviewBack(pane.id)) return
          store.navigateHistory(-1)
        }}
      >
        <IconBack />
      </button>

      <button
        className="iconbtn"
        type="button"
        title="前进 (Ctrl+→)"
        aria-label="前进"
        onClick={() => {
          if (pane.kind === 'web' && isElectron() && webviewForward(pane.id)) return
          store.navigateHistory(1)
        }}
      >
        <IconForward />
      </button>

      <button
        className="iconbtn"
        type="button"
        title="在文件夹与网站之间切换 (Ctrl+Tab)"
        aria-label={pane.kind === 'files' ? '切换到网站' : '切换到文件夹'}
        onClick={() => store.togglePaneMode()}
      >
        {pane.kind === 'files' ? <IconGlobe /> : <IconFolder />}
      </button>

      {/* One field, always visible: no click-to-edit step. */}
      <div
        className="location__field"
        data-testid="location-field"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flex: 1,
          minWidth: 0,
          height: 28,
          padding: '0 4px 0 7px',
          boxSizing: 'border-box',
          background: 'var(--wg-bg-sunken)',
          border: `1px solid ${focused ? 'var(--wg-accent)' : 'var(--wg-border)'}`,
          borderRadius: 'var(--wg-radius-sm)',
        }}
      >
        <span
          style={{ display: 'inline-flex', flexShrink: 0, color: 'var(--wg-text-faint)' }}
          aria-hidden="true"
        >
          {pane.kind === 'web' ? <IconGlobe /> : <IconFolder />}
        </span>

        <input
          ref={inputRef}
          className="location__input"
          data-testid="location-input"
          aria-label={pane.kind === 'web' ? '网址或搜索词' : '路径或搜索词'}
          value={draft}
          spellCheck={false}
          placeholder={
            pane.kind === 'web' ? '输入网址，或搜索词' : '输入路径，或搜索文件名（回车搜索）'
          }
          style={{
            flex: 1,
            minWidth: 0,
            height: '100%',
            padding: 0,
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'var(--wg-text)',
            fontFamily: 'var(--wg-font-mono)',
            fontSize: 12,
          }}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => {
            setFocused(true)
            event.target.select()
          }}
          onBlur={() => {
            setFocused(false)
            setDraft(current)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              setDraft(current)
              blur()
            }
          }}
        />

        {willSearch && (
          <button
            className="location__hint"
            type="button"
            data-testid="location-search-hint"
            title="回车搜索这个名字"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => commit(true)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              flexShrink: 0,
              height: 20,
              padding: '0 7px',
              border: '1px solid var(--wg-accent)',
              borderRadius: 'var(--wg-radius-sm)',
              background: 'var(--wg-accent-soft)',
              color: 'var(--wg-text)',
              fontSize: 11,
              cursor: 'pointer',
            }}
          >
            <IconSearch />
            搜索
          </button>
        )}
      </div>

      {search && (
        <div
          className="location__search"
          data-testid="location-search-state"
          style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}
        >
          <span
            style={{ fontSize: 11, color: 'var(--wg-text-muted)', whiteSpace: 'nowrap' }}
            title={search.reason ? `搜索结束：${search.reason}` : undefined}
          >
            {search.running ? `搜索中 · ${search.results.length}` : `结果 ${search.results.length}`}
          </span>
          {search.running ? (
            <button
              className="iconbtn"
              type="button"
              title="取消搜索"
              aria-label="取消搜索"
              data-testid="location-search-cancel"
              onClick={() => cancelSearch(pane.id, 'cancelled')}
            >
              <IconClose />
            </button>
          ) : (
            <button
              className="iconbtn"
              type="button"
              title="退出搜索结果"
              aria-label="退出搜索结果"
              data-testid="location-search-exit"
              onClick={() => store.setPaneSearch(pane.id, null)}
            >
              <IconClose />
            </button>
          )}
        </div>
      )}

      {/* View switcher: only file panes have views. Kept here because this is
          the pane's toolbar row, and it belongs next to the address. */}
      {pane.kind === 'files' && (
        <div className="viewseg" role="group" aria-label="视图切换">
          {(
            [
              ['detail', '详细信息', IconDetail],
              ['icons', '图标', IconGrid],
              ['list', '列表', IconList],
              ['content', '内容', IconContent],
              ['wall', '照片墙', IconWall],
            ] as const
          ).map(([mode, label, Icon]) => {
            const current = (pane.files?.viewMode ?? 'detail') === mode
            return (
              <button
                key={mode}
                type="button"
                className={`viewseg__btn${current ? ' viewseg__btn--on' : ''}`}
                title={label}
                aria-label={label}
                aria-pressed={current}
                data-view-mode={mode}
                onClick={() => store.setViewMode(pane.id, mode)}
              >
                <Icon />
              </button>
            )
          })}
          {/* 「信息」列开关：只在详情视图下有意义。
           *
           * Pulse 的做法是"配合图片尺寸、拍摄时间、音乐或视频信息列查找素材"——
           * 信息列按需打开，因为读元信息要解析文件头，不便宜。 */}
          {(pane.files?.viewMode ?? 'detail') === 'detail' && (
            <button
              type="button"
              className={`viewseg__btn${pane.files?.showInfoColumn ? ' viewseg__btn--on' : ''}`}
              title="信息列（图片尺寸、拍摄参数）"
              aria-label="信息列"
              aria-pressed={pane.files?.showInfoColumn === true}
              data-info-column="toggle"
              onClick={() => store.toggleInfoColumn(pane.id)}
            >
              <IconInfo />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/* View-mode glyphs. Same stroke language as the rest of the pane chrome. */
function IconDetail() {
  return (
    <Icon>
      <path d="M2 4h12M2 8h12M2 12h12" />
    </Icon>
  )
}

/** 信息列：一条带刻度的尺子 —— 读的是尺寸/参数这类"度量"。 */
function IconInfo() {
  return (
    <Icon>
      <path d="M2 11.5h12M4 11.5v-3M6.5 11.5v-5M9 11.5v-2M11.5 11.5v-6" />
    </Icon>
  )
}

function IconGrid() {
  return (
    <Icon>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
    </Icon>
  )
}

function IconList() {
  return (
    <Icon>
      <path d="M5 4h9M5 8h9M5 12h9" />
      <circle cx="2.5" cy="4" r=".9" fill="currentColor" />
      <circle cx="2.5" cy="8" r=".9" fill="currentColor" />
      <circle cx="2.5" cy="12" r=".9" fill="currentColor" />
    </Icon>
  )
}

function IconContent() {
  return (
    <Icon>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <path d="M5 6h6M5 9h6M5 12h3" />
    </Icon>
  )
}

function IconWall() {
  return (
    <Icon>
      <rect x="2" y="3" width="5" height="5" rx="1" />
      <rect x="9" y="3" width="5" height="5" rx="1" />
      <rect x="2" y="9.5" width="5" height="3.5" rx="1" />
      <rect x="9" y="9.5" width="5" height="3.5" rx="1" />
    </Icon>
  )
}