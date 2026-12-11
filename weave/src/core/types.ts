/**
 * Core domain types for Weave.
 *
 * The central idea: a "location" is either a file path or a web URL, and both
 * are navigable, breadcrumb-able and bookmark-able. That is what makes a
 * website a virtual directory rather than a separate feature.
 */

export type Risk =
  | 'read'
  | 'view'
  | 'organize'
  | 'create'
  | 'move'
  | 'system'
  | 'external'
  | 'delete'
  | 'permanent_delete'
  | 'submit'
  | 'user_only'

export type PermissionGroup =
  | 'view'
  | 'organize'
  | 'create'
  | 'files'
  | 'external'
  | 'locked'
  | 'web'
  | 'submit'

export type PaneKind = 'files' | 'web'

export interface FileLocation {
  kind: 'file'
  path: string
}

export interface WebLocation {
  kind: 'web'
  url: string
}

export type Location = FileLocation | WebLocation

export interface FileEntry {
  name: string
  path: string
  type: 'file' | 'directory' | 'other'
  size?: number
  modified?: number
  /** Present for search hits: the directory the entry was found in. */
  parent?: string
  /** Present for .url / .webloc entries so the UI can open them in place. */
  url?: string
  mime?: string
}

export interface Bookmark {
  id: string
  label: string
  location: Location
}

export interface Workspace {
  id: string
  name: string
  color: string
  roots: Location[]
}

/**
 * A pane is a container. Its kind may change (files -> web -> files) while
 * each variant keeps its own state, so switching back restores the previous
 * scroll position, directory and history.
 */
export interface PaneState {
  id: string
  kind: PaneKind
  /** Where the pane currently points. */
  location: Location
  /** Per-kind preserved state, keyed by kind. */
  files?: FilePaneState
  web?: WebPaneState
}

export type ViewMode = 'detail' | 'icons' | 'list' | 'content' | 'wall'

export interface FilePaneState {
  path: string
  selected: string[]
  scrollTop: number
  history: string[]
  historyIndex: number
  /** Which of the five views this directory remembers. */
  viewMode?: ViewMode
  /** 详情视图是否显示「信息」列（图片尺寸、拍摄参数等）。 */
  showInfoColumn?: boolean
}

export interface WebPaneState {
  url: string
  title: string
  scrollTop: number
  history: string[]
  historyIndex: number
}

export interface PaneLayout {
  id: string
  /** Fraction of the available width, 0..1. */
  weight: number
}

export interface WeaveContext {
  panes: PaneState[]
  activePaneId: string
  activeLocation: Location
  selectedPaths: string[]
  assistantOpen: boolean
  assistantDock: AssistantDock
  workspaceId: string | null
}

export type AssistantDock = 'bottom' | 'left' | 'right' | 'float'

export interface AssistantEvent {
  type: 'text' | 'tool' | 'artifact' | 'done' | 'error'
  text?: string
  tool?: ToolCall
  artifact?: Artifact
  error?: string
}

export interface ToolCall {
  id: string
  name: string
  status: 'running' | 'ok' | 'error'
  summary?: string
  detail?: string
  error?: string
  args?: Record<string, unknown>
}

export interface Artifact {
  id: string
  path: string
  kind: 'file' | 'dataset' | 'report'
  note?: string
  rows?: number
}
