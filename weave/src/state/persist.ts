/**
 * Layout persistence.
 *
 * Persists the parts of the UI that should survive a restart: tabs and their
 * pane layouts, the assistant dock and height, the theme, bookmarks and
 * workspaces. Everything here is plain JSON.
 *
 * Deliberately NOT persisted: live session data (messages, tool calls), the
 * current selection, scroll offsets, and anything containing a secret. Those
 * are runtime state, not preferences.
 *
 * Validation is explicit: a stored blob from an older version, or one that a
 * user edited, is discarded rather than half-applied.
 */

import type { AssistantDock, Location, PaneState, Workspace } from '../core/types'

const STORAGE_KEY = 'weave.state.v1'
const VERSION = 1

export interface PersistedTab {
  id: string
  panes: PaneState[]
  layouts: Record<string, number>
  activePaneId: string
}

export interface PersistedState {
  tabs: PersistedTab[]
  activeTabId: string
  assistantOpen: boolean
  assistantDock: AssistantDock
  assistantHeight: number
  assistantMode?: 'embed' | 'external' | 'mock' | 'null'
  assistantUrl?: string
  theme: 'dark' | 'light'
  bookmarks: { id: string; label: string; location: Location }[]
  workspaces: Workspace[]
  activeWorkspaceId: string | null
}

function isLocation(value: unknown): value is Location {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { kind?: unknown; path?: unknown; url?: unknown }
  if (candidate.kind === 'file') return typeof candidate.path === 'string'
  if (candidate.kind === 'web') return typeof candidate.url === 'string'
  return false
}

function isPane(value: unknown): value is PaneState {
  if (!value || typeof value !== 'object') return false
  const pane = value as Partial<PaneState>
  if (typeof pane.id !== 'string') return false
  if (pane.kind !== 'files' && pane.kind !== 'web') return false
  return isLocation(pane.location)
}

function isTab(value: unknown): value is PersistedTab {
  if (!value || typeof value !== 'object') return false
  const tab = value as Partial<PersistedTab>
  if (typeof tab.id !== 'string') return false
  if (!Array.isArray(tab.panes) || !tab.panes.length) return false
  if (!tab.panes.every(isPane)) return false
  if (typeof tab.activePaneId !== 'string') return false
  if (!tab.layouts || typeof tab.layouts !== 'object') return false
  return true
}

/** Read persisted state, returning null when absent or unusable. */
export function loadPersisted(): PersistedState | null {
  let raw
  try {
    raw = localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object') return null
  if (parsed.version !== VERSION) return null
  const data = parsed.data
  if (!data || typeof data !== 'object') return null
  if (!Array.isArray(data.tabs) || !data.tabs.length || !data.tabs.every(isTab)) return null
  if (typeof data.activeTabId !== 'string') return null

  return {
    tabs: data.tabs,
    activeTabId: data.activeTabId,
    assistantOpen: data.assistantOpen !== false,
    assistantDock: (['bottom', 'left', 'right', 'float'] as const).includes(data.assistantDock)
      ? data.assistantDock
      : 'bottom',
    assistantHeight: Number.isFinite(data.assistantHeight) ? data.assistantHeight : 300,
    assistantMode: (['embed', 'external', 'mock', 'null'] as const).includes(data.assistantMode)
      ? data.assistantMode
      : undefined,
    assistantUrl: typeof data.assistantUrl === 'string' ? data.assistantUrl : undefined,
    theme: data.theme === 'light' ? 'light' : 'dark',
    bookmarks: Array.isArray(data.bookmarks)
      ? data.bookmarks.filter(
          (b: unknown) =>
            Boolean(b) &&
            typeof (b as { id?: unknown }).id === 'string' &&
            typeof (b as { label?: unknown }).label === 'string' &&
            isLocation((b as { location?: unknown }).location),
        )
      : [],
    workspaces: Array.isArray(data.workspaces) ? data.workspaces : [],
    activeWorkspaceId: typeof data.activeWorkspaceId === 'string' ? data.activeWorkspaceId : null,
  }
}

/** Write persisted state. Failures are ignored: a full quota must not break the UI. */
export function savePersisted(state: PersistedState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: VERSION, data: state }))
  } catch {
    /* storage unavailable or full: keep running with in-memory state */
  }
}

export function clearPersisted(): void {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

/** Test helper: the key this module owns. */
export const PERSIST_KEY = STORAGE_KEY
