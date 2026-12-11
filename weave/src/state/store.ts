/**
 * Application store.
 *
 * A single owner of all state so that actions, the UI and the assistant all
 * mutate through the same path. This mirrors the reference design's "one
 * action table, five entry points" rule: the UI never mutates state directly,
 * it dispatches an action.
 *
 * Tabs each own a full pane layout. The snapshot also exposes `panes`,
 * `layouts` and `activePaneId` as mirrors of the active tab, so components
 * read the active layout without knowing tabs exist.
 */

import { useSyncExternalStore } from 'react'
import type {
  AssistantDock,
  Artifact,
  FileEntry,
  Location,
  PaneState,
  ToolCall,
  ViewMode,
  WeaveContext,
  Workspace,
} from '../core/types'
import { basename, joinPath } from '../core/location'
import { listDirectory, MOCK_ROOT, MOCK_TREE } from '../mock/fs'
import { loadPersisted, savePersisted } from './persist'
import { defaultTagState, loadTagState, makeTag, saveTagState, type Tag } from './tags'
import {
  defaultToolbarState,
  loadToolbarState,
  saveToolbarState,
  normalizeItems,
  moveItem as moveToolbarItem,
  insertSeparator as insertToolbarSeparator,
  removeItem as removeToolbarItem,
  addItem as addToolbarItem,
  SEPARATOR,
  type ToolbarItem,
  type ToolbarState,
} from './toolbar'
import {
  loadAliasState,
  saveAliasState,
  defaultAliasState,
  setAlias as setAliasState,
  clearAlias as clearAliasState,
  aliasOf as aliasOfState,
  validateAlias,
  type AliasState,
} from './aliases'
import {
  addStaged,
  makeStagingItem,
  pasteStaged,
  removeStaged,
  type StagingItem,
  type StagingOp,
} from './staging'
import { isElectron, listUndoEntries, statEntry, undoEntry, type UndoEntry } from '../core/fs-bridge'
import { defaultPermissions, type PermissionGroup, type PermissionState } from '../core/permissions'
import { GRANTS_STORAGE_KEY, GRANTS_VERSION, activeGrants, loadGrantsFromStorage, makeGrantId, sanitizeGrants, type Grant } from '../core/grants'
import type { AssistantMode } from '../core/assistant-providers'
import { DEFAULT_ASSISTANT } from '../core/assistant-providers'
import type { ActionResult } from '../core/actions'

export interface Message {
  id: string
  role: 'user' | 'assistant'
  text?: string
  tools: ToolCall[]
  artifacts: Artifact[]
}

/** One tab: a complete pane layout with its own focus. */
export interface Tab {
  id: string
  panes: PaneState[]
  layouts: Record<string, number>
  activePaneId: string
}

/**
 * One pending permission prompt.
 *
 * The store owns the request; the confirmation dialog resolves it. This keeps
 * "may I run this" out of the action handler so both the UI and the assistant
 * go through the same gate.
 */
export interface PendingConfirm {
  id: string
  actionId: string
  title: string
  reason: string
  group: string
  args: Record<string, unknown>
  /** 这次动作作用在哪个路径上，用来决定目录级授权是否覆盖它。 */
  path?: string
  /** 这个分组能不能给"一直允许"（iles / submit 不能）。 */
  allowAlwaysAllow?: boolean
  resolve: (decision: ConfirmDecision) => void
}

/**
 * 确认卡的结果。
 *
 * 从布尔值升级成决策对象：用户除了"这次行不行"，还可以选择"这个文件夹 30 分钟"
 * 或"这个文件夹一直"。后两种会落成一条 grant，之后同一范围内的动作不再弹卡 ——
 * 这是 AI 能连续干活的前提。
 */
export type ConfirmDecision =
  | { allow: false }
  | { allow: true; scope: 'once' }
  | { allow: true; scope: 'folder'; folder: string; minutes: number | null }

/** Which engine an unrecognised address-bar query goes to. */
export type SearchEngine = 'bing' | 'google' | 'baidu' | 'custom'

export interface PaneSearch {
  query: string
  root: string
  results: FileEntry[]
  running: boolean
  done: boolean
  total: number
  reason?: string
}

/** Build the URL for a query using the configured engine. */
export function searchUrlFor(engine: SearchEngine, customUrl: string, query: string): string {
  const q = encodeURIComponent(query)
  switch (engine) {
    case 'google':
      return `https://www.google.com/search?q=${q}`
    case 'baidu':
      return `https://www.baidu.com/s?wd=${q}`
    case 'custom':
      return customUrl.includes('%s') ? customUrl.replace('%s', q) : customUrl || `https://www.bing.com/search?q=${q}`
    default:
      return `https://www.bing.com/search?q=${q}`
  }
}

/** Where the right-click tag picker should appear, when it is open. */
export interface TagMenuTarget {
  path: string
  name: string
  x: number
  y: number
}

export interface AppState {
  tabs: Tab[]
  activeTabId: string

  /** Mirrors of the active tab, rebuilt on every state change. */
  panes: PaneState[]
  layouts: Record<string, number>
  activePaneId: string

  bookmarks: { id: string; label: string; location: Location }[]
  workspaces: Workspace[]
  activeWorkspaceId: string | null

  /** User labels, persisted under their own key (see state/tags.ts). */
  tags: Tag[]
  /** Absolute path -> tag ids. */
  tagAssignments: Record<string, string[]>
  /** Open tag picker target; null when the picker is closed. */
  tagMenu: TagMenuTarget | null

  /** Staging area: references the user parked to copy or move later. */
  staging: StagingItem[]
  stagingOpen: boolean

  assistantOpen: boolean
  assistantDock: AssistantDock
  assistantHeight: number
  assistantMode: AssistantMode
  assistantUrl: string
  messages: Message[]
  assistantConnected: boolean

  commandPaletteOpen: boolean
  settingsOpen: boolean
  /** 全局快速搜索面板是否打开。 */
  quickSearchOpen: boolean
  /** 别名：真实路径 -> 更好记的名字。 */
  aliases: AliasState
  /** 顶栏固定命令（用户可自定义）。 */
  toolbar: ToolbarState
  /** 正在起别名的路径（null = 没打开对话框）。 */
  aliasTarget: string | null
  /** 当前目录内的过滤（按窗格）。undefined = 没开过滤条；'' = 开着但还没输。 */
  paneFilters: Record<string, string | undefined>
  permissions: PermissionState
  /** 按范围授权。见 core/grants.ts。 */
  grants: Grant[]
  /** Where an unrecognised address-bar query goes. */
  searchEngine: SearchEngine
  searchEngineUrl: string
  /** Per-pane search results, keyed by pane id. */
  searches: Record<string, PaneSearch>
  renameDialogOpen: boolean
  pendingConfirm: PendingConfirm | null
  toast: { text: string; kind: 'info' | 'warn' } | null

  /** 活动面板（撤销 + AI 审计）是否打开。浮层，不占窗格。 */
  activityOpen: boolean
  /** 当前文件夹最近的可逆操作，新的在前；空数组就是"真的没有"。 */
  undoEntries: UndoEntry[]
  /** 正在从磁盘读撤销记录，面板据此显示加载态而不是假空态。 */
  undoLoading: boolean

  /** Bumped whenever the mock filesystem changes underneath React. */
  fsRevision: number

  theme: 'dark' | 'light'
}

let paneCounter = 0
let tabCounter = 0

function nextPaneId(): string {
  paneCounter += 1
  return `pane-${paneCounter}`
}

function nextTabId(): string {
  tabCounter += 1
  return `tab-${tabCounter}`
}

/**
 * 让 id 计数器跳过已存在的 id。
 *
 * 为什么必须做：计数器是模块级的，重启后从 0 开始；而恢复出来的标签带着
 * 上次会话的 id（tab-1…tab-3）。于是"新建标签"会生成 tab-2 —— 和已存在的
 * 撞车。重复 id 会让 React 的 key 冲突，切换和关闭全部失效，界面上表现为
 * **顶部标签点不动**。这个 bug 只在"用完关掉、再打开、再新建标签"之后出现，
 * 所以很容易漏测。
 */
function syncIdCounters(tabs: Tab[]): void {
  for (const tab of tabs) {
    const tabMatch = /^tab-(\d+)$/.exec(tab.id ?? '')
    if (tabMatch) tabCounter = Math.max(tabCounter, Number(tabMatch[1]))
    for (const pane of tab.panes ?? []) {
      const paneMatch = /^pane-(\d+)$/.exec(pane.id ?? '')
      if (paneMatch) paneCounter = Math.max(paneCounter, Number(paneMatch[1]))
    }
  }
}

/**
 * 丢掉 id 重复的标签（保留第一个）。
 *
 * 老版本可能已经写过重复 id 的状态，光修计数器救不回来 —— 恢复时去重，
 * 用户的标签栏才会立刻恢复正常，而不是要他去清应用数据。
 */
function dedupeTabs(tabs: Tab[]): Tab[] {
  const seen = new Set<string>()
  const out: Tab[] = []
  for (const tab of tabs) {
    if (!tab || typeof tab.id !== 'string' || !tab.id) continue
    if (seen.has(tab.id)) continue
    seen.add(tab.id)
    out.push(tab)
  }
  return out
}

function makeFilePane(path: string): PaneState {
  return {
    id: nextPaneId(),
    kind: 'files',
    location: { kind: 'file', path },
    files: { path, selected: [], scrollTop: 0, history: [path], historyIndex: 0 },
    web: { url: '', title: '', scrollTop: 0, history: [], historyIndex: -1 },
  }
}

function makeTab(path = MOCK_ROOT): Tab {
  const pane = makeFilePane(path)
  return { id: nextTabId(), panes: [pane], layouts: { [pane.id]: 1 }, activePaneId: pane.id }
}

function initialState(): AppState {
  const tab = makeTab()
  // Tags live in their own versioned blob; a stale or corrupt one falls back to
  // the starter set instead of blocking startup.
  const tagState = loadTagState() ?? defaultTagState()
  const base: AppState = {
    tabs: [tab],
    activeTabId: tab.id,
    panes: tab.panes,
    layouts: tab.layouts,
    activePaneId: tab.activePaneId,
    bookmarks: [
      { id: 'b1', label: '项目A', location: { kind: 'file', path: joinPath(MOCK_ROOT, '项目A') } },
      { id: 'b2', label: '素材', location: { kind: 'file', path: joinPath(MOCK_ROOT, '素材') } },
      { id: 'b3', label: 'Example', location: { kind: 'web', url: 'https://example.com/' } },
    ],
    workspaces: [
      {
        id: 'w1',
        name: '素材 → 项目 → 交付',
        color: '#4c8dff',
        roots: [
          { kind: 'file', path: joinPath(MOCK_ROOT, '素材') },
          { kind: 'file', path: joinPath(MOCK_ROOT, '项目A') },
          { kind: 'file', path: joinPath(MOCK_ROOT, '交付') },
        ],
      },
    ],
    activeWorkspaceId: 'w1',
    tags: tagState.tags,
    tagAssignments: tagState.assignments,
    tagMenu: null,
    staging: [],
    stagingOpen: false,
    assistantOpen: true,
    assistantDock: 'float',
    assistantHeight: 300,
    assistantMode: DEFAULT_ASSISTANT.mode,
    assistantUrl: DEFAULT_ASSISTANT.url,
    messages: [],
    assistantConnected: true,
    commandPaletteOpen: false,
    settingsOpen: false,
    quickSearchOpen: false,
    aliases: loadAliasState() ?? defaultAliasState(),
    toolbar: loadToolbarState() ?? defaultToolbarState(),
    aliasTarget: null,
    paneFilters: {},
    permissions: defaultPermissions(),
    grants: loadGrantsFromStorage(),
    searchEngine: 'bing',
    searchEngineUrl: '',
    searches: {},
    renameDialogOpen: false,
    pendingConfirm: null,
    toast: null,
    activityOpen: false,
    undoEntries: [],
    undoLoading: false,
    fsRevision: 0,
    theme: 'dark',
  }

  // Restore whatever the user left behind, keeping live-session fields fresh.
  const restored = loadPersisted()
  if (!restored) return base

  // 去重 → 同步计数器 → 再决定活动标签。顺序不能反：先用重复 id 选活动标签，
  // 会选中一个随后被丢掉的标签。
  const restoredTabs = dedupeTabs(restored.tabs)
  const tabs = restoredTabs.length ? restoredTabs : base.tabs
  syncIdCounters(tabs)
  const activeTabId = tabs.some((t) => t.id === restored.activeTabId)
    ? restored.activeTabId
    : tabs[0].id

  return {
    ...base,
    tabs,
    activeTabId,
    bookmarks: restored.bookmarks.length ? restored.bookmarks : base.bookmarks,
    workspaces: restored.workspaces.length ? restored.workspaces : base.workspaces,
    activeWorkspaceId: restored.activeWorkspaceId,
    assistantOpen: restored.assistantOpen,
    assistantDock: restored.assistantDock,
    assistantHeight: restored.assistantHeight,
    assistantMode: restored.assistantMode ?? base.assistantMode,
    assistantUrl: restored.assistantUrl ?? base.assistantUrl,
    theme: restored.theme,
  }
}

type Listener = () => void

class Store {
  private state: AppState = initialState()
  private listeners = new Set<Listener>()
  private persistTimer: number | null = null
  /** Bumped per tag filter, so a slow lookup cannot overwrite a newer one. */
  private tagFilterSeq = 0

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): AppState => this.state

  /** Replace the state, then refresh the active-tab mirrors. */
  private set(patch: Partial<AppState>): void {
    const merged = { ...this.state, ...patch }
    const tab = merged.tabs.find((t) => t.id === merged.activeTabId) ?? merged.tabs[0]
    this.state = {
      ...merged,
      activeTabId: tab.id,
      panes: tab.panes,
      layouts: tab.layouts,
      activePaneId: tab.activePaneId,
    }
    this.schedulePersist()
    this.listeners.forEach((l) => l())
  }

  /**
   * Persist the durable slice of the UI, debounced so a drag or a burst of
   * keystrokes does not hit localStorage on every frame.
   */
  private schedulePersist(): void {
    if (this.persistTimer !== null) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      savePersisted({
        tabs: this.state.tabs,
        activeTabId: this.state.activeTabId,
        assistantOpen: this.state.assistantOpen,
        assistantDock: this.state.assistantDock,
        assistantHeight: this.state.assistantHeight,
        assistantMode: this.state.assistantMode,
        assistantUrl: this.state.assistantUrl,
        theme: this.state.theme,
        bookmarks: this.state.bookmarks,
        workspaces: this.state.workspaces,
        activeWorkspaceId: this.state.activeWorkspaceId,
      })
    }, 250) as unknown as number
  }

  setTheme(theme: 'dark' | 'light'): void {
    this.set({ theme })
  }

  /** Rewrite the active tab and re-derive the mirrors. */
  private updateActiveTab(updater: (tab: Tab) => Tab): void {
    const current = this.activeTab()
    const next = updater(current)
    this.set({
      tabs: this.state.tabs.map((t) => (t.id === next.id ? next : t)),
    })
  }

  activeTab(): Tab {
    return this.state.tabs.find((t) => t.id === this.state.activeTabId) ?? this.state.tabs[0]
  }

  context(): WeaveContext {
    const active = this.state.panes.find((p) => p.id === this.state.activePaneId) ?? this.state.panes[0]
    return {
      panes: this.state.panes,
      activePaneId: active.id,
      activeLocation: active.location,
      selectedPaths: active.files?.selected ?? [],
      assistantOpen: this.state.assistantOpen,
      assistantDock: this.state.assistantDock,
      workspaceId: this.state.activeWorkspaceId,
    }
  }

  activePane(): PaneState {
    return this.state.panes.find((p) => p.id === this.state.activePaneId) ?? this.state.panes[0]
  }

  // ---- tabs ---------------------------------------------------------

  newTab(): void {
    const tab = makeTab()
    // 兜底：即使前面哪条路漏了同步，也不允许出现重复 id。
    let candidate = tab.id
    while (this.state.tabs.some((existing) => existing.id === candidate)) {
      candidate = nextTabId()
    }
    const safeTab = candidate === tab.id ? tab : { ...tab, id: candidate }
    this.set({ tabs: [...this.state.tabs, safeTab], activeTabId: safeTab.id })
  }

  selectTab(id: string): void {
    if (this.state.tabs.some((t) => t.id === id)) this.set({ activeTabId: id })
  }

  closeTab(id: string): void {
    if (this.state.tabs.length <= 1) return
    const remaining = this.state.tabs.filter((t) => t.id !== id)
    const activeTabId =
      this.state.activeTabId === id ? remaining[Math.max(0, remaining.length - 1)].id : this.state.activeTabId
    this.set({ tabs: remaining, activeTabId })
  }

  /** The tab chip's label: the active pane's last path segment or host. */
  tabTitle(tab: Tab): string {
    const pane = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]
    if (!pane) return '新标签页'
    if (pane.kind === 'web') {
      try {
        return new URL(pane.web?.url ?? '').hostname || '网页'
      } catch {
        return '网页'
      }
    }
    return basename(pane.files?.path ?? '') || '此电脑'
  }

  tabIcon(tab: Tab): string {
    const pane = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]
    if (pane?.kind === 'web') return '🌐'
    return '📁'
  }

  // ---- pane helpers -------------------------------------------------

  updatePane(id: string, patch: Partial<PaneState>): void {
    this.updateActiveTab((tab) => ({
      ...tab,
      panes: tab.panes.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    }))
  }

  setActivePane(id: string): void {
    this.updateActiveTab((tab) =>
      tab.panes.some((p) => p.id === id) ? { ...tab, activePaneId: id } : tab,
    )
  }

  /** Switch the active pane to show a file directory. */
  openPath(path: string, paneId?: string): void {
    const id = paneId ?? this.state.activePaneId
    const pane = this.state.panes.find((p) => p.id === id)
    if (!pane) return
    const history = pane.files?.history ?? []
    const historyIndex = (pane.files?.historyIndex ?? -1) + 1
    this.updateActiveTab((tab) => ({
      ...tab,
      activePaneId: id,
      panes: tab.panes.map((p) =>
        p.id === id
          ? {
              ...p,
              kind: 'files',
              location: { kind: 'file', path },
              files: {
                path,
                selected: [],
                scrollTop: 0,
                history: [...history.slice(0, historyIndex), path],
                historyIndex,
              },
            }
          : p,
      ),
    }))
  }

  /**
   * Switch the active pane to show a website, in place.
   *
   * This is the core of "open a website inside a folder without jumping
   * around": the pane keeps its identity, and its previous file state is
   * preserved so switching back restores it.
   */
  openWeb(url: string, paneId?: string): void {
    const id = paneId ?? this.state.activePaneId
    const pane = this.state.panes.find((p) => p.id === id)
    if (!pane) return
    const history = pane.web?.history ?? []
    const historyIndex = (pane.web?.historyIndex ?? -1) + 1
    let title = url
    try {
      title = new URL(url).hostname
    } catch {
      /* keep url */
    }
    this.updateActiveTab((tab) => ({
      ...tab,
      activePaneId: id,
      panes: tab.panes.map((p) =>
        p.id === id
          ? {
              ...p,
              kind: 'web',
              location: { kind: 'web', url },
              web: {
                url,
                title,
                scrollTop: 0,
                history: [...history.slice(0, historyIndex), url],
                historyIndex,
              },
            }
          : p,
      ),
    }))
  }

  /**
   * Mirror a navigation that already happened inside a webview.
   *
   * The webview owns real browser history; this only updates what the address
   * bar and breadcrumbs display, so it must not push a new history entry.
   */
  /**
   * Switch a pane's view mode.
   *
   * Stored on the pane's file state so each directory remembers how it was last
   * shown; the mode travels with navigation instead of being a global setting.
   */
  /**
   * 详情视图的「信息」列开关。
   *
   * Pulse 的做法是"配合图片尺寸、拍摄时间、音乐或视频信息列查找素材"——
   * 信息列是**按需打开**的，因为大多数时候用不上，而且读元信息不便宜。
   */
  toggleInfoColumn(paneId: string): void {
    const pane = this.state.panes.find((p) => p.id === paneId)
    if (!pane?.files) return
    this.updatePane(paneId, { files: { ...pane.files, showInfoColumn: !pane.files.showInfoColumn } })
  }

  setViewMode(paneId: string, mode: ViewMode): void {
    const pane = this.state.panes.find((p) => p.id === paneId)
    if (!pane || !pane.files) return
    this.updatePane(paneId, { files: { ...pane.files, viewMode: mode } })
  }

  syncWebLocation(paneId: string, url: string, title?: string): void {
    const pane = this.state.panes.find((p) => p.id === paneId)
    if (!pane || pane.kind !== 'web' || !pane.web) return
    if (pane.web.url === url && (!title || pane.web.title === title)) return

    this.updatePane(paneId, {
      location: { kind: 'web', url },
      web: {
        ...pane.web,
        url,
        title: title || pane.web.title || url,
      },
    })
  }

  /** Toggle the active pane between its file view and its web view. */
  togglePaneMode(): void {
    const pane = this.activePane()
    if (pane.kind === 'files') {
      const last = pane.web?.history?.[pane.web.historyIndex]
      this.openWeb(last ?? 'https://example.com/', pane.id)
    } else {
      const last = pane.files?.history?.[pane.files.historyIndex]
      this.openPath(last ?? MOCK_ROOT, pane.id)
    }
  }

  navigateHistory(direction: -1 | 1): void {
    const pane = this.activePane()
    if (pane.kind === 'files' && pane.files) {
      const next = pane.files.historyIndex + direction
      if (next < 0 || next >= pane.files.history.length) return
      const path = pane.files.history[next]
      this.updatePane(pane.id, {
        files: { ...pane.files, path, historyIndex: next, selected: [] },
        location: { kind: 'file', path },
      })
      return
    }
    if (pane.kind === 'web' && pane.web) {
      const next = pane.web.historyIndex + direction
      if (next < 0 || next >= pane.web.history.length) return
      const url = pane.web.history[next]
      this.updatePane(pane.id, {
        web: { ...pane.web, url, historyIndex: next, title: url },
        location: { kind: 'web', url },
      })
    }
  }

  // ---- selection ----------------------------------------------------

  toggleSelection(path: string): void {
    const pane = this.activePane()
    if (!pane.files) return
    const selected = pane.files.selected.includes(path)
      ? pane.files.selected.filter((p) => p !== path)
      : [...pane.files.selected, path]
    this.updatePane(pane.id, { files: { ...pane.files, selected } })
  }

  clearSelection(): void {
    const pane = this.activePane()
    if (!pane.files) return
    this.updatePane(pane.id, { files: { ...pane.files, selected: [] } })
  }

  // ---- layout -------------------------------------------------------

  splitPane(): void {
    const pane = this.activePane()
    const fresh = makeFilePane(pane.kind === 'files' ? pane.files?.path ?? MOCK_ROOT : MOCK_ROOT)
    this.updateActiveTab((tab) => ({
      ...tab,
      panes: [...tab.panes, fresh],
      layouts: { ...tab.layouts, [pane.id]: 0.5, [fresh.id]: 0.5 },
      activePaneId: fresh.id,
    }))
  }

  closePane(id: string): void {
    if (this.state.panes.length <= 1) return
    this.updateActiveTab((tab) => {
      const remaining = tab.panes.filter((p) => p.id !== id)
      const share = 1 / remaining.length
      const layouts: Record<string, number> = {}
      remaining.forEach((p) => {
        layouts[p.id] = share
      })
      return {
        ...tab,
        panes: remaining,
        layouts,
        activePaneId: remaining[0].id,
      }
    })
  }

  /** Replace the whole weight map, used by the drag-resize splitters. */
  setLayouts(layouts: Record<string, number>): void {
    this.updateActiveTab((tab) => ({ ...tab, layouts }))
  }

  setAssistantHeight(height: number): void {
    this.set({ assistantHeight: Math.max(120, Math.min(640, height)) })
  }

  /**
   * Re-publish state so panes re-read the mock filesystem.
   *
   * The mock tree is mutable and lives outside React, so after a create or a
   * move the tree has changed but no snapshot has. Bumping a counter is enough
   * to make every pane recompute its listing.
   */
  refresh(): void {
    this.set({ fsRevision: this.state.fsRevision + 1 })
  }

  // ---- assistant ----------------------------------------------------

  setAssistantDock(dock: AssistantDock): void {
    this.set({ assistantDock: dock })
  }

  /** Choose which assistant the panel hosts. See assistant-providers.ts. */
  setAssistantProvider(mode: AssistantMode, url?: string): void {
    this.set({ assistantMode: mode, ...(url === undefined ? {} : { assistantUrl: url }) })
  }

  toggleAssistant(): void {
    this.set({ assistantOpen: !this.state.assistantOpen })
  }

  pushMessage(message: Message): void {
    this.set({ messages: [...this.state.messages, message] })
  }

  updateMessage(id: string, patch: Partial<Message>): void {
    this.set({
      messages: this.state.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)),
    })
  }

  /**
   * 新增一条授权。
   *
   * 授权是用户主动给的，所以这里不做二次确认；调用方（确认卡）已经把范围
   * 写清楚给用户看过了。
   */
  addGrant(input: Omit<Grant, 'id' | 'createdAt'>): Grant {
    const grant: Grant = { ...input, id: makeGrantId(), createdAt: Date.now() }
    this.set({ grants: [...activeGrants(this.state.grants, Date.now()), grant] })
    this.persistGrants()
    return grant
  }

  revokeGrant(id: string): void {
    this.set({ grants: this.state.grants.filter((grant) => grant.id !== id) })
    this.persistGrants()
  }

  clearGrants(): void {
    this.set({ grants: [] })
    this.persistGrants()
  }

  private persistGrants(): void {
    try {
      localStorage.setItem(
        GRANTS_STORAGE_KEY,
        JSON.stringify({ version: GRANTS_VERSION, data: { grants: this.state.grants } }),
      )
    } catch {
      // localStorage 满或被禁用时降级为内存态：授权在当前会话仍然生效。
    }
  }

  /** 启动时恢复授权。过期项直接丢掉，坏数据整体丢弃。 */
  restoreGrants(): void {
    try {
      const raw = localStorage.getItem(GRANTS_STORAGE_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw)
      if (parsed?.version !== GRANTS_VERSION) return
      this.set({ grants: activeGrants(sanitizeGrants(parsed?.data?.grants), Date.now()) })
    } catch {
      // 一份坏掉的授权表比没有更危险，直接不用。
    }
  }

  /**
   * 新建一个工作区，root 取自当前所有窗格的位置。
   *
   * 工作区不是"收藏夹的别名"：它的意思是"这几处一起干活"，所以建的时候直接
   * 抓当前窗格的位置，比让用户再逐个挑一遍更接近真实意图。
   */
  createWorkspace(name: string, roots?: Location[]): Workspace {
    const snapshot = this.state
    const fromPanes = snapshot.panes
      .map((pane) => pane.location)
      .filter((location) => Boolean(location))
    const palette = ['#4c8dff', '#4ec97f', '#f0a33a', '#c46bff', '#ff6b8a']
    const workspace: Workspace = {
      id: `w${Date.now()}`,
      name: name.trim() || '新工作区',
      color: palette[snapshot.workspaces.length % palette.length],
      roots: roots?.length ? roots : fromPanes,
    }
    this.set({ workspaces: [...snapshot.workspaces, workspace] })
    return workspace
  }

  removeWorkspace(id: string): void {
    this.set({ workspaces: this.state.workspaces.filter((item) => item.id !== id) })
  }

  addBookmark(label: string, location: Location): void {
    this.set({
      bookmarks: [...this.state.bookmarks, { id: `b${Date.now()}`, label, location }],
    })
  }

  removeBookmark(id: string): void {
    this.set({ bookmarks: this.state.bookmarks.filter((item) => item.id !== id) })
  }

  setPermission(group: PermissionGroup, value: boolean): void {
    this.set({ permissions: { ...this.state.permissions, [group]: value } })
  }

  setSearchEngine(engine: SearchEngine, url?: string): void {
    this.set({ searchEngine: engine, ...(url === undefined ? {} : { searchEngineUrl: url }) })
  }

  /** Replace a pane's search state; used for start, streaming hits and finish. */
  setPaneSearch(paneId: string, next: PaneSearch | null): void {
    const searches = { ...this.state.searches }
    if (next === null) delete searches[paneId]
    else searches[paneId] = next
    this.set({ searches })
  }

  appendSearchHits(paneId: string, entries: FileEntry[]): void {
    const current = this.state.searches[paneId]
    if (!current) return
    this.setPaneSearch(paneId, { ...current, results: [...current.results, ...entries] })
  }
  setSettingsOpen(open: boolean): void {
    this.set({ settingsOpen: open })
  }

  /** 打开/关闭全局快速搜索。 */
  setQuickSearch(open: boolean): void {
    this.set({ quickSearchOpen: open })
  }

  /**
   * 当前目录内的过滤文本（按窗格）。
   *
   * 和整盘搜索分开：整盘搜索要扫磁盘、要等；这个是"我眼前这个文件夹里有没有"，
   * 输完就出结果。空串表示不过滤。
   */
  setPaneFilter(paneId: string, text: string): void {
    this.set({ paneFilters: { ...this.state.paneFilters, [paneId]: text } })
  }

  /** 打开过滤条（还没输内容）。 */
  openPaneFilter(paneId: string): void {
    if (this.state.paneFilters[paneId] !== undefined) return
    this.set({ paneFilters: { ...this.state.paneFilters, [paneId]: '' } })
  }

  clearPaneFilter(paneId: string): void {
    const next = { ...this.state.paneFilters }
    delete next[paneId]
    this.set({ paneFilters: next })
  }

  /** Cycle to the next tab, wrapping around. */
  selectNextTab(): void {
    const tabs = this.state.tabs
    if (tabs.length < 2) return
    const index = tabs.findIndex((t) => t.id === this.state.activeTabId)
    this.selectTab(tabs[(index + 1) % tabs.length].id)
  }

  setCommandPalette(open: boolean): void {
    this.set({ commandPaletteOpen: open })
  }

  setRenameDialog(open: boolean): void {
    this.set({ renameDialogOpen: open })
  }

  /**
   * Ask the user to approve one action.
   *
   * Returns a decision, not a boolean: besides "this once", the card can grant a
   * folder-scoped window. That grant is what lets the assistant do a series of
   * operations without a prompt per file — the point of the whole model.
   */
  requestConfirm(request: Omit<PendingConfirm, 'id' | 'resolve'>): Promise<ConfirmDecision> {
    return new Promise((resolve) => {
      const previous = this.state.pendingConfirm
      if (previous) previous.resolve({ allow: false })

      const id = `c${Date.now()}`
      this.set({
        pendingConfirm: {
          ...request,
          id,
          resolve: (decision: ConfirmDecision) => {
            const current = this.state.pendingConfirm
            if (current?.id === id) this.set({ pendingConfirm: null })
            if (decision.allow && decision.scope === 'folder') {
              this.addGrant({
                group: request.group as PermissionGroup,
                scope: 'folder',
                folder: decision.folder,
                expiresAt:
                  decision.minutes === null ? null : Date.now() + decision.minutes * 60_000,
                note: request.title,
              })
            }
            resolve(decision)
          },
        },
      })
    })
  }

  resolveConfirm(decision: ConfirmDecision): void {
    this.state.pendingConfirm?.resolve(decision)
  }

  showToast(text: string, kind: 'info' | 'warn' = 'info'): void {
    this.set({ toast: { text, kind } })
    setTimeout(() => {
      if (this.state.toast?.text === text) this.set({ toast: null })
    }, 2600)
  }

  // ---- 活动 / 撤销 ---------------------------------------------------

  /**
   * 当前文件窗格对应的文件夹。
   *
   * 撤销日志按文件夹存（`<folder>/.folder/undo.log`），不是全局一张栈：一次操作
   * 属于"它发生的那个目录"。撤到一半跳到别的盘，是最容易误伤的路径。
   */
  currentFolderPath(): string {
    const active = this.state.panes.find((pane) => pane.id === this.state.activePaneId)
    const pane = active?.kind === 'files' ? active : this.state.panes.find((item) => item.kind === 'files')
    return pane?.files?.path ?? ''
  }

  setActivityOpen(open: boolean): void {
    this.set({ activityOpen: open })
    // 打开面板必然要最新记录：磁盘上的日志可能已被 AI / 另一个窗口改过。
    if (open) void this.refreshUndoEntries()
  }

  toggleActivity(): void {
    this.setActivityOpen(!this.state.activityOpen)
  }

  /**
   * 重新读一次撤销记录。
   *
   * 读失败按"没有记录"处理并在面板里如实说明，不保留上一轮旧数据冒充新鲜结果。
   */
  async refreshUndoEntries(folder?: string): Promise<void> {
    if (!isElectron()) {
      // 浏览器原型没有真实文件：这里空就是空，不编造演示数据。
      this.set({ undoEntries: [], undoLoading: false })
      return
    }
    // 历史是全局的，不要求当前窗格是文件夹；folder 只作为可选的作用域提示。
    const target = folder ?? this.currentFolderPath()
    this.set({ undoLoading: true })
    try {
      const entries = await listUndoEntries(target, 60)
      this.set({ undoEntries: entries, undoLoading: false })
    } catch {
      this.set({ undoEntries: [], undoLoading: false })
    }
  }

  /** 撤销指定一条记录。失败（已撤过 / 不可逆 / 原位置被占）原样告诉用户。 */
  async undoByEntryId(id: string): Promise<{ ok: boolean; message?: string }> {
    // 撤销历史是全局的：当前窗格不是文件夹也照样能撤（例如你在网页窗格里
    // 按了 Ctrl+Z）。folder 只作为作用域提示。
    const folder = this.currentFolderPath()
    const result = await undoEntry(folder, id)
    if (result.ok) {
      // message 本身就是一句完整的话（"已把「a」改回「b」"），别再套一层"已撤销"。
      this.showToast(result.message || '已撤销上一步操作')
      // 文件确实回到了原位，窗格必须重读，否则界面会继续显示撤销前的目录。
      this.refresh()
    } else {
      this.showToast(result.message || '撤销失败', 'warn')
    }
    await this.refreshUndoEntries(folder)
    return { ok: result.ok, message: result.message }
  }

  /**
   * 撤销最近一条可撤销记录（Ctrl+Z / 命令面板 / 助手都走这里）。
   *
   * 先重读磁盘再挑：内存里的列表可能是打开面板时的快照，撤错条目比"多读一次"
   * 危险得多。不可逆（删除）与已撤销的条目会被跳过——最近那条删不掉，就继续往
   * 前找，而不是直接说"没有可撤销的操作"。
   */
  async undoLatest(): Promise<{ ok: boolean; message?: string }> {
    // 全局历史：Ctrl+Z 不要求当前窗格是文件夹 —— 否则在网页窗格里按了没反应，
    // 而用户刚在另一个目录里做过操作。
    if (!isElectron()) {
      this.showToast('浏览器原型没有可撤销的操作', 'warn')
      return { ok: false, message: '没有可撤销的操作' }
    }
    const folder = this.currentFolderPath()
    await this.refreshUndoEntries(folder)
    const target = this.state.undoEntries.find((entry) => entry.reversible && !entry.undone)
    if (!target) {
      this.showToast('没有可撤销的操作', 'warn')
      return { ok: false, message: '没有可撤销的操作' }
    }
    return this.undoByEntryId(target.id)
  }

  // ---- aliases -------------------------------------------------------

  /**
   * 给路径起别名。
   *
   * 别名只影响**显示与导航** —— 复制路径、拖拽、打开、删除拿到的永远是真路径。
   * 这正是它和"重命名"的区别：重命名会破坏工程里的引用，别名不会。
   */
  setAlias(path: string, alias: string): { ok: boolean; message?: string } {
    const check = validateAlias(alias)
    if (!check.ok) {
      this.showToast(check.reason, 'warn')
      return { ok: false, message: check.reason }
    }
    const next = setAliasState(this.state.aliases, path, alias)
    saveAliasState(next)
    this.set({ aliases: next })
    return { ok: true }
  }

  /** 取消别名。 */
  clearAlias(path: string): void {
    const next = clearAliasState(this.state.aliases, path)
    saveAliasState(next)
    this.set({ aliases: next })
  }

  // ---- toolbar -------------------------------------------------------

  /**
   * 顶栏固定命令。
   *
   * 用户固定的是**动作 id**，不是界面元素 —— 动作表是菜单、右键、快捷键、
   * AI 用的同一张表。所以固定下来的命令永远和它在本来的位置表现一致，
   * 不会出现"两套实现"。
   */
  setToolbarItems(items: ToolbarItem[]): void {
    /* 从 window 上读 registry，而不是从 App 的局部 ref。
     *
     * registry 本来就是全局单例（App 把它挂在 window.__weaveRegistry 上，
     * 命令面板和 MCP 都从那儿读）。store 直接读同一份，
     * 就不必依赖 App 内部的一个 ref —— 那样的话 store 换个地方用就会炸。 */
    const registry = (window as never as { __weaveRegistry?: { list: () => Array<{ id: string }> } }).__weaveRegistry
    const available = new Set<string>((registry?.list() ?? []).map((def) => def.id))
    const normalized = normalizeItems(items, available)
    const next = { items: normalized }
    saveToolbarState(next)
    this.set({ toolbar: next })
  }

  /** 上下移动一项。 */
  moveToolbarItem(from: number, to: number): void {
    this.setToolbarItems(moveToolbarItem(this.state.toolbar.items, from, to))
  }

  /** 在某个位置插一条分隔线。 */
  addToolbarSeparator(at: number): void {
    this.setToolbarItems(insertToolbarSeparator(this.state.toolbar.items, at))
  }

  /** 移除一项。 */
  removeToolbarItem(at: number): void {
    this.setToolbarItems(removeToolbarItem(this.state.toolbar.items, at))
  }

  /** 固定一个命令。 */
  addToolbarItem(id: string): void {
    this.setToolbarItems(addToolbarItem(this.state.toolbar.items, id))
  }

  /** 恢复默认布局。 */
  resetToolbar(): void {
    const next = defaultToolbarState()
    saveToolbarState(next)
    this.set({ toolbar: next })
  }

  /** 打开/关闭别名对话框。 */
  setAliasTarget(path: string | null): void {
    this.set({ aliasTarget: path })
  }

  /** 某个路径的别名（没有就 null）。 */
  aliasOf(path: string): string | null {
    return aliasOfState(this.state.aliases, path)
  }

  // ---- tags ---------------------------------------------------------

  /** Persist and publish the tag slice. Tags have their own key, not the layout. */
  private commitTags(tags: Tag[], tagAssignments: Record<string, string[]>): void {
    saveTagState({ tags, assignments: tagAssignments })
    this.set({ tags, tagAssignments })
  }

  /** Create a tag and return it, so a picker can attach it immediately. */
  addTag(name: string, color?: string): Tag {
    const tag = makeTag(name, color)
    this.commitTags([...this.state.tags, tag], this.state.tagAssignments)
    return tag
  }

  /** Delete a tag and every reference to it, so no orphan ids remain. */
  removeTag(tagId: string): void {
    const assignments: Record<string, string[]> = {}
    for (const [path, ids] of Object.entries(this.state.tagAssignments)) {
      const kept = ids.filter((id) => id !== tagId)
      if (kept.length) assignments[path] = kept
    }
    this.commitTags(
      this.state.tags.filter((tag) => tag.id !== tagId),
      assignments,
    )
  }

  /** Attach or detach one tag on one path. */
  toggleFileTag(path: string, tagId: string): void {
    if (!path || !this.state.tags.some((tag) => tag.id === tagId)) return
    const current = this.state.tagAssignments[path] ?? []
    const ids = current.includes(tagId) ? current.filter((id) => id !== tagId) : [...current, tagId]
    const assignments = { ...this.state.tagAssignments }
    if (ids.length) assignments[path] = ids
    else delete assignments[path]
    this.commitTags(this.state.tags, assignments)
  }

  /** How many paths carry a tag; what the sidebar shows next to the name. */
  tagCount(tagId: string): number {
    let count = 0
    for (const ids of Object.values(this.state.tagAssignments)) {
      if (ids.includes(tagId)) count += 1
    }
    return count
  }

  tagsForPath(path: string): string[] {
    return this.state.tagAssignments[path] ?? []
  }

  /** Open or close the right-click tag picker. */
  setTagMenu(target: TagMenuTarget | null): void {
    this.set({ tagMenu: target })
  }

  /**
   * Filter the active file pane to the files carrying one tag.
   *
   * This reuses the pane's search slot (`setPaneSearch`) so tagged files are
   * rows like any search hit: selection, preview and the "结果 N / 退出" chrome
   * all keep working without a second result UI. The query keeps a `tag:`
   * prefix so the pane's state says *why* it is filtered.
   */
  async openTagFilter(tagId: string): Promise<void> {
    const tag = this.state.tags.find((item) => item.id === tagId)
    if (!tag) return

    const pane =
      this.state.panes.find((item) => item.kind === 'files' && item.id === this.state.activePaneId) ??
      this.state.panes.find((item) => item.kind === 'files')
    if (!pane) {
      this.showToast('当前没有文件窗格', 'warn')
      return
    }
    this.setActivePane(pane.id)

    const paths = Object.entries(this.state.tagAssignments)
      .filter(([, ids]) => ids.includes(tagId))
      .map(([path]) => path)

    const query = `tag:${tag.name}`
    const root = pane.files?.path ?? ''
    // Last click wins: a slower stat must not overwrite a newer filter.
    this.tagFilterSeq += 1
    const seq = this.tagFilterSeq

    const results = await Promise.all(
      paths.map(async (path): Promise<FileEntry> => {
        const entry = await statEntry(path).catch(() => undefined)
        if (entry) return { ...entry, parent: entry.parent ?? dirOf(path) }
        // A tagged file that is gone still shows, so the user can decide.
        return { name: basename(path) || path, path, type: 'file', parent: dirOf(path) }
      }),
    )
    if (seq !== this.tagFilterSeq) return

    this.setPaneSearch(pane.id, {
      query,
      root,
      results,
      running: false,
      done: true,
      total: results.length,
      reason: paths.length ? 'tag' : 'tag-empty',
    })
    this.showToast(`标签「${tag.name}」：${results.length} 个文件`)
  }

  // ---- staging ------------------------------------------------------

  /** Add paths to the staging area; `op` is the operation the user chose. */
  stagePaths(paths: string[], op: StagingOp = 'copy'): number {
    const incoming = paths
      .filter((path): path is string => Boolean(path))
      .map((path) => makeStagingItem(path, op))
    if (!incoming.length) return 0
    this.set({ staging: addStaged(this.state.staging, incoming) })
    return incoming.length
  }

  /**
   * Stage what the user right-clicked.
   *
   * A right-click inside a multi-row selection means the whole selection: the
   * row under the pointer is just where the menu happens to open.
   */
  stageTargets(path: string, op: StagingOp = 'copy'): void {
    if (!path) return
    const selected = this.context().selectedPaths
    const targets = selected.includes(path) ? selected : [path]
    const added = this.stagePaths(targets, op)
    if (added) this.showToast(`已加入暂存区 ${added} 项（${op === 'move' ? '移动' : '复制'}）`)
  }

  unstagePath(path: string): void {
    this.set({ staging: removeStaged(this.state.staging, path) })
  }

  clearStaging(): void {
    this.set({ staging: [] })
  }

  setStagingOpen(open: boolean): void {
    this.set({ stagingOpen: open })
  }

  /** Paste everything staged into the active pane's directory. */
  async pasteStaging(): Promise<void> {
    const target = this.activePane().files?.path
    if (!target) {
      this.showToast('当前窗格不是文件夹', 'warn')
      return
    }
    if (!this.state.staging.length) {
      this.showToast('暂存区是空的', 'warn')
      return
    }

    const result = await pasteStaged(this.state.staging, target)
    this.set({ staging: result.remaining })
    this.showToast(result.message, result.ok ? 'info' : 'warn')
    if (result.copied + result.moved > 0) this.refresh()
  }
}

/** Parent directory of a path, for entries that arrive without one. */
function dirOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : path
}

export const store = new Store()

export function useStore<T>(selector: (state: AppState) => T): T {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getSnapshot()),
    () => selector(store.getSnapshot()),
  )
}

export function useStoreSnapshot(): AppState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

export { listDirectory, MOCK_ROOT, MOCK_TREE }
export type { ActionResult }
