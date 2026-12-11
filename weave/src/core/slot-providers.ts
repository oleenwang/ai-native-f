/**
 * Built-in Slot contributions.
 *
 * The first version of plugin UI does **not** load third-party JavaScript: the
 * document CSP is strict, and loading remote code into the host window would
 * need a sandbox we do not have yet. Instead, a plugin manifest *declares which
 * built-in contribution it enables*:
 *
 *   { "ui": { "slots": [{ "name": "sidebar.bottom", "entry": "slots/notes.js" }] } }
 *
 * `entry` is looked up in `BUILTIN_SLOT_ENTRIES` below. A manifest can only turn
 * on a contribution the host already ships, so the trust boundary is still the
 * process, exactly like the MCP side of the plugin system. The honest limit:
 * real third-party Slot plugins need dynamic module loading plus a sandbox, and
 * that is deliberately out of scope for v1.
 *
 * Registration is an effect. `acquireBuiltinSlots()` installs the declarations
 * the first time a `<SlotHost>` mounts and disposes them when the last one
 * unmounts, so closing/hiding the host leaves no contribution behind.
 *
 * Weave's own contributions are declared through the very same path
 * (`CORE_DECLARATION`), but they are always on: a stock install has a real user
 * for every one of the seven slots, which is also what makes the seam testable
 * without installing anything.
 */

import {
  createElement as h,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
  type ReactElement,
} from 'react'
import {
  isSlotName,
  registerSlot,
  type SlotComponent,
  type SlotName,
  type SlotContributionMeta,
  type SlotProps,
} from './slots'
import { isElectron, readTextFile, scanFolderIntoKnowledge } from './fs-bridge'
import type { PaneState } from './types'

/* --------------------------------------------------------------------------
 * Host-side extension of the controlled prop surface
 *
 * `slots.ts` is the frozen contract (`paneId`, `compact`, `locale`). A host that
 * knows which folder it is showing passes that down as one more controlled prop
 * instead of handing over the store: the contribution still cannot reach past
 * what the host chooses to publish. The extension lives here, next to the
 * contributions that read it, so the registry itself does not grow for it.
 * ------------------------------------------------------------------------ */

export interface WeaveSlotProps extends SlotProps {
  /** Absolute path of the folder this host is scoped to. */
  folder?: string
  /** Which settings page is on screen (`settings.sections` only). */
  tab?: string
}

/** Narrow the controlled props to the host extension without widening `slots.ts`. */
function hostProps(props: SlotProps): WeaveSlotProps {
  return props as WeaveSlotProps
}

/**
 * The folder the UI is "in": the active pane when it shows files, else the first
 * file pane. Hosts pass this down so a contribution never reads the store.
 */
export function currentFolder(panes: readonly PaneState[], activePaneId: string): string | undefined {
  const active = panes.find((pane) => pane.id === activePaneId)
  if (active?.kind === 'files' && active.files?.path) return active.files.path
  const first = panes.find((pane) => pane.kind === 'files' && pane.files?.path)
  return first?.files?.path
}

/* --------------------------------------------------------------------------
 * Text catalog
 *
 * The prototype is zh-CN only, so the default catalog is the whole story. A
 * host can pass `locale` in the slot props later without changing a component.
 * ------------------------------------------------------------------------ */

const COPY: Record<string, string> = {
  'notes.entry': '便签',
  'notes.title': '便签',
  'notes.placeholder': '随手记点什么…',
  'notes.saved': '已保存',
  'notes.hint': '便签由插件贡献，数据保存在本机。',
  'notes.close': '关闭便签面板',
  'notes.plugin': '插件',

  'index.built': '已建索引',
  'index.missing': '未建索引',
  'index.browser': '无索引',
  'index.title.built': '这个文件夹自带的倒排索引（.folder/index.json）',
  'index.title.missing': '这个文件夹还没有 .folder/index.json：工具栏的「建索引」会扫一遍目录',
  'index.title.browser': '浏览器原型不读取本机 .folder，所以这里没有索引可报',

  'knowledge.title': '知识库',
  'knowledge.folder': '文件夹',
  'knowledge.none': '这个文件夹还没有知识库（缺少 .folder/）。',
  'knowledge.browser': '浏览器原型不读取本机 .folder，所以这里只能显示占位。',
  'knowledge.schema': 'schema 版本',
  'knowledge.events': '事件',
  'knowledge.docs': '存活文档',
  'knowledge.index': '倒排索引',
  'knowledge.index.none': '未建',
  'knowledge.index.stale': '落后于事件日志',
  'knowledge.index.builtAt': '建索引时间',
  'knowledge.projection.note': '投影没能读到',
  'knowledge.recent': '最近摄入',
  'knowledge.recent.empty': '还没有摄入任何文档。',
  'knowledge.contributed': '本节由 Slot 贡献（settings.sections），显示在「关于」页。',

  'knowledge.tab': '知识',
  'knowledge.tab.index': '索引文档',
  'knowledge.tab.terms': 'term',
  'knowledge.tab.none': '这个文件夹还没有建索引。',
  'knowledge.tab.folder': '当前文件夹',

  'build.label': '建索引',
  'build.busy': '扫描中…',
  'build.hint.electron': '扫描这个文件夹，把文件差异写进它自带的 .folder（事件日志 + 投影）',
  'build.hint.browser': '浏览器原型里不能扫描本机目录',
  'build.done': '已写入',

  'empty.hint': '这个目录是空的——可以把文件拖进来，或用地址栏搜别处。',
  'stash.hint': '加入暂存区：把这一行拖到左下角暂存区，再决定复制还是移动。',
}

function text(locale: Readonly<Record<string, string>> | undefined, key: string): string {
  return locale?.[key] ?? COPY[key] ?? key
}

/* --------------------------------------------------------------------------
 * Icons: inline SVG, 16-viewBox, currentColor — no emoji, no icon font.
 * ------------------------------------------------------------------------ */

function svg(children: ReactElement[], size = 14): ReactElement {
  return h(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
      focusable: 'false',
    },
    ...children,
  )
}

const NoteIcon = () => svg([h('path', { key: 'a', d: 'M3 3.5h10v7.5L10 13.5H3z' }), h('path', { key: 'b', d: 'M13 11h-3v2.5' }), h('path', { key: 'c', d: 'M5 6.5h6M5 9h4' })])

const CloseIcon = () => svg([h('path', { key: 'a', d: 'M4.5 4.5l7 7M11.5 4.5l-7 7' })])

/* --------------------------------------------------------------------------
 * The notes contribution: a sidebar.bottom entry that opens a floating panel
 * ------------------------------------------------------------------------ */

const NOTE_STORAGE_KEY = 'weave-plugin-notes'

function readNote(): string {
  try {
    return window.localStorage.getItem(NOTE_STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

/**
 * A sticky note that lives in the sidebar.
 *
 * It keeps its own state and its own storage: a contribution is a guest, it does
 * not read the app store and it does not write app state. Its panel is rendered
 * inside the contribution itself, so unmounting the host removes it completely.
 */
export function NotesContribution({ compact, locale }: SlotProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(readNote)
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [hovered, setHovered] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const onChange = (value: string) => {
    setDraft(value)
    try {
      window.localStorage.setItem(NOTE_STORAGE_KEY, value)
      setSavedAt(new Date().toLocaleTimeString())
    } catch {
      setSavedAt(null)
    }
  }

  const entryStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 7,
    width: compact ? 'calc(100% - 12px)' : 'calc(100% - 16px)',
    margin: compact ? '6px 6px 0' : '6px 8px 0',
    padding: compact ? '6px 0' : '6px 8px',
    justifyContent: compact ? 'center' : 'flex-start',
    border: '1px solid var(--wg-border)',
    borderRadius: 'var(--wg-radius-md)',
    background: open ? 'var(--wg-accent-soft)' : hovered ? 'var(--wg-bg-hover)' : 'none',
    color: open ? 'var(--wg-text)' : 'var(--wg-text-muted)',
    fontSize: 12,
    textAlign: 'left',
    cursor: 'pointer',
    flexShrink: 0,
  }

  const panelStyle: CSSProperties = {
    position: 'fixed',
    left: 10,
    bottom: 'calc(var(--wg-status-h) + 14px)',
    zIndex: 60,
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    width: 264,
    maxHeight: '46vh',
    padding: 10,
    boxSizing: 'border-box',
    border: '1px solid var(--wg-border)',
    borderRadius: 'var(--wg-radius-lg)',
    background: 'var(--wg-bg-raised)',
    color: 'var(--wg-text)',
    boxShadow: 'var(--wg-shadow)',
    fontFamily: 'var(--wg-font-sans)',
  }

  return h(
    'div',
    { style: { display: 'contents' } },
    h(
      'button',
      {
        type: 'button',
        'data-testid': 'slot-notes-entry',
        'aria-label': text(locale, 'notes.entry'),
        'aria-expanded': open,
        title: text(locale, 'notes.entry'),
        style: entryStyle,
        onClick: () => setOpen((value) => !value),
        onMouseEnter: () => setHovered(true),
        onMouseLeave: () => setHovered(false),
      },
      h(NoteIcon, null),
      compact ? null : h('span', { key: 'label' }, text(locale, 'notes.entry')),
    ),
    open
      ? h(
          'div',
          {
            'data-testid': 'slot-notes-panel',
            role: 'dialog',
            'aria-label': text(locale, 'notes.title'),
            style: panelStyle,
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { flex: 1, fontSize: 12, fontWeight: 600 } }, text(locale, 'notes.title')),
            h(
              'button',
              {
                type: 'button',
                'data-testid': 'slot-notes-close',
                'aria-label': text(locale, 'notes.close'),
                title: text(locale, 'notes.close'),
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 20,
                  height: 20,
                  padding: 0,
                  border: 0,
                  borderRadius: 'var(--wg-radius-sm)',
                  background: 'none',
                  color: 'var(--wg-text-muted)',
                  cursor: 'pointer',
                },
                onClick: () => setOpen(false),
              },
              h(CloseIcon, null),
            ),
          ),
          h('textarea', {
            key: 'editor',
            ref: inputRef,
            'data-testid': 'slot-notes-input',
            placeholder: text(locale, 'notes.placeholder'),
            value: draft,
            onChange: (event: ChangeEvent<HTMLTextAreaElement>) => onChange(event.target.value),
            style: {
              flex: 1,
              minHeight: 120,
              resize: 'none',
              padding: '8px 10px',
              boxSizing: 'border-box',
              borderRadius: 'var(--wg-radius-sm)',
              border: '1px solid var(--wg-border)',
              background: 'var(--wg-bg-sunken)',
              color: 'var(--wg-text)',
              fontFamily: 'var(--wg-font-sans)',
              fontSize: 13,
              lineHeight: 1.6,
            },
          }),
          h(
            'div',
            { style: { fontSize: 11, color: 'var(--wg-text-faint)' } },
            savedAt ? `${text(locale, 'notes.saved')} · ${savedAt}` : text(locale, 'notes.hint'),
          ),
        )
      : null,
  )
}

/* --------------------------------------------------------------------------
 * Reading a folder's knowledge base through the existing filesystem bridge
 *
 * Nothing here needs a new IPC. `folder-core` keeps everything it owns in
 * `<folder>/.folder/`, and those are ordinary files, so the renderer can read
 * them over the same read-only bridge the preview uses:
 *
 *   .folder/schema_version   one integer, the storage schema of the folder
 *   .folder/events.log       the only authority: one JSON event per line
 *   .folder/projection.json  derived cache: headSeq + counts + live files
 *   .folder/index.json       derived inverted index (docCount / termCount)
 *
 * The index is the one file that can be tens of megabytes for four numbers, so
 * only its first few KB are read and the counters are matched out of the head
 * of the JSON. That is a deliberate bound, not a parse shortcut: a truncated
 * prefix is never treated as a whole document.
 * ------------------------------------------------------------------------ */

/** `folder-core`'s metadata directory, relative to the folder itself. */
const FOLDER_META_DIR = '.folder'
/** Head of index.json: it carries docCount/termCount near the front. */
const INDEX_HEAD_BYTES = 8 * 1024
/** A bigger projection is reported as "not read" instead of parsed. */
const PROJECTION_LIMIT_BYTES = 512 * 1024

export interface KnowledgeDoc {
  path: string
  updatedAt: number
}

export interface FolderKnowledge {
  /** False in the browser prototype: there is no real folder to read. */
  readable: boolean
  /** True when `<folder>/.folder/` exists. */
  initialized: boolean
  schemaVersion: number | null
  /** Last event seq, i.e. how many events the log holds. */
  eventCount: number | null
  /** Live (non-tombstoned) files in the projection. */
  docCount: number | null
  lastEventAt: string | null
  /** `<folder>/.folder/index.json` exists. */
  indexBuilt: boolean
  indexDocCount: number | null
  indexTermCount: number | null
  indexBuiltAt: string | null
  /** The index watermark is behind the event log's head. */
  indexStale: boolean | null
  indexBytes: number | null
  /** Newest documents in the projection, most recent first. */
  recentDocs: KnowledgeDoc[]
  /** Why the projection detail is missing, when it is. */
  projectionNote: string | null
}

function emptyKnowledge(readable: boolean): FolderKnowledge {
  return {
    readable,
    initialized: false,
    schemaVersion: null,
    eventCount: null,
    docCount: null,
    lastEventAt: null,
    indexBuilt: false,
    indexDocCount: null,
    indexTermCount: null,
    indexBuiltAt: null,
    indexStale: null,
    indexBytes: null,
    recentDocs: [],
    projectionNote: null,
  }
}

/** Join a path segment with whichever separator the folder already uses. */
function metaPath(folder: string, name: string): string {
  const trimmed = folder.replace(/[\\/]+$/, '')
  const separator = trimmed.includes('\\') ? '\\' : '/'
  return `${trimmed}${separator}${FOLDER_META_DIR}${separator}${name}`
}

function metaDir(folder: string): string {
  const trimmed = folder.replace(/[\\/]+$/, '')
  const separator = trimmed.includes('\\') ? '\\' : '/'
  return `${trimmed}${separator}${FOLDER_META_DIR}`
}

interface TextRead {
  text: string
  size: number
}

/** Read a bounded slice of a text file; `null` when the bridge cannot answer. */
async function readSlice(filePath: string, limit: number): Promise<TextRead | null> {
  const bridge = typeof window !== 'undefined' ? window.weave : undefined
  if (!bridge?.fs?.read) return null
  try {
    const result = await bridge.fs.read(filePath, limit)
    if (!result?.ok || typeof result.text !== 'string') return null
    return { text: result.text, size: Number(result.size ?? result.text.length) }
  } catch {
    return null
  }
}

/**
 * First integer value of `field` in a JSON fragment.
 *
 * The index head is read as a prefix, so it is not necessarily parseable; these
 * two readers pull the few scalars that sit near the front of the document.
 */
function numberField(text: string, field: string): number | null {
  const match = new RegExp(`"${field}"\\s*:\\s*(\\d+)`).exec(text)
  return match ? Number(match[1]) : null
}

function stringField(text: string, field: string): string | null {
  const match = new RegExp(`"${field}"\\s*:\\s*"([^"]*)"`).exec(text)
  return match ? match[1] : null
}

/**
 * Read one folder's knowledge state. Never throws: every failure is a value, so
 * one unreadable folder cannot take a status bar down.
 */
export async function readFolderKnowledge(folder: string | undefined): Promise<FolderKnowledge> {
  const bridge = typeof window !== 'undefined' ? window.weave : undefined
  if (!folder || !isElectron() || !bridge?.fs?.list) return emptyKnowledge(false)

  const knowledge = emptyKnowledge(true)

  let listing: { ok: boolean; entries?: { name: string; size?: number }[] } | null = null
  try {
    listing = await bridge.fs.list(metaDir(folder))
  } catch {
    listing = null
  }
  // No `.folder/` (or it is unreadable): the honest answer is "not built yet",
  // not a fabricated zero that looks like a real, empty knowledge base.
  if (!listing?.ok || !Array.isArray(listing.entries)) return knowledge
  knowledge.initialized = true

  const sizes = new Map<string, number>()
  for (const entry of listing.entries) {
    if (entry && typeof entry.name === 'string') sizes.set(entry.name, Number(entry.size ?? 0))
  }

  if (sizes.has('schema_version')) {
    const schema = await readSlice(metaPath(folder, 'schema_version'), 4096)
    const parsed = schema ? Number(schema.text.trim()) : NaN
    if (Number.isInteger(parsed)) knowledge.schemaVersion = parsed
  }

  if (sizes.has('projection.json')) {
    const projection = await readSlice(metaPath(folder, 'projection.json'), PROJECTION_LIMIT_BYTES)
    if (projection && projection.size > PROJECTION_LIMIT_BYTES) {
      knowledge.projectionNote = '投影超过 512 KB，未读明细'
    } else if (projection) {
      try {
        const parsed = JSON.parse(projection.text) as {
          schemaVersion?: unknown
          headSeq?: unknown
          lastEventAt?: unknown
          counts?: { live?: unknown }
          files?: unknown
        }
        if (typeof parsed?.headSeq === 'number') knowledge.eventCount = parsed.headSeq
        if (knowledge.schemaVersion === null && typeof parsed?.schemaVersion === 'number') {
          knowledge.schemaVersion = parsed.schemaVersion
        }
        if (typeof parsed?.lastEventAt === 'string') knowledge.lastEventAt = parsed.lastEventAt
        const live = Number(parsed?.counts?.live)
        if (Number.isFinite(live)) knowledge.docCount = live
        const files = Array.isArray(parsed?.files) ? parsed.files : []
        knowledge.recentDocs = files
          .filter((entry): entry is { path: unknown; updatedAt?: unknown; deleted?: unknown } =>
            Boolean(entry) && typeof (entry as { path?: unknown }).path === 'string',
          )
          .filter((entry) => entry.deleted !== true)
          .map((entry) => ({ path: String(entry.path), updatedAt: Number(entry.updatedAt) || 0 }))
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .slice(0, 3)
      } catch {
        knowledge.projectionNote = '投影 JSON 读不了（可能正在重建）'
      }
    }
  }

  if (sizes.has('index.json')) {
    knowledge.indexBuilt = true
    knowledge.indexBytes = sizes.get('index.json') ?? null
    const head = await readSlice(metaPath(folder, 'index.json'), INDEX_HEAD_BYTES)
    if (head) {
      knowledge.indexDocCount = numberField(head.text, 'docCount')
      knowledge.indexTermCount = numberField(head.text, 'termCount')
      knowledge.indexBuiltAt = stringField(head.text, 'builtAt')
      const lastProcessed = numberField(head.text, 'lastProcessedSeq')
      if (lastProcessed !== null && knowledge.eventCount !== null) {
        knowledge.indexStale = lastProcessed < knowledge.eventCount
      }
    }
  }

  return knowledge
}

/* --------------------------------------------------------------------------
 * Change signal
 *
 * The built-in contributions read `.folder/` directly, so something has to say
 * "that folder was written to". A tiny module-level counter is enough: it is not
 * app state, it carries no payload, and a contribution that just wrote bumps it.
 * ------------------------------------------------------------------------ */

let knowledgeVersion = 0
const knowledgeListeners = new Set<() => void>()

/** Tell every reader the folder was written, so they re-read `.folder/`. */
export function markKnowledgeChanged(): void {
  knowledgeVersion += 1
  for (const listener of [...knowledgeListeners]) {
    try {
      listener()
    } catch {
      // One stale reader must not stop the rest from refreshing.
    }
  }
}

function subscribeKnowledge(listener: () => void): () => void {
  knowledgeListeners.add(listener)
  return () => {
    knowledgeListeners.delete(listener)
  }
}

/** The knowledge state of `folder`, re-read when the folder or the signal changes. */
export function useFolderKnowledge(folder: string | undefined): {
  knowledge: FolderKnowledge
  loading: boolean
} {
  const version = useSyncExternalStore(
    subscribeKnowledge,
    () => knowledgeVersion,
    () => knowledgeVersion,
  )
  const [knowledge, setKnowledge] = useState<FolderKnowledge>(() => emptyKnowledge(false))
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void readFolderKnowledge(folder).then((value) => {
      if (cancelled) return
      setKnowledge(value)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [folder, version])

  return { knowledge, loading }
}

/* --------------------------------------------------------------------------
 * Shared bits for the built-ins
 * ------------------------------------------------------------------------ */

const IndexIcon = () =>
  svg([
    h('path', { key: 'a', d: 'M2.5 3.5h11v9h-11z' }),
    h('path', { key: 'b', d: 'M5 6h6M5 8.5h6M5 11h3' }),
  ])

const BuildIcon = () =>
  svg([
    h('path', { key: 'a', d: 'M2.5 8a5.5 5.5 0 1 1 1.7 4' }),
    h('path', { key: 'b', d: 'M2 12.5V9h3.5' }),
    h('path', { key: 'c', d: 'M8 5.5v3l2 1.2' }),
  ])

const StashIcon = () =>
  svg([
    h('path', { key: 'a', d: 'M2 10.5V13h12v-2.5' }),
    h('path', { key: 'b', d: 'M8 2v7.5M5.5 7L8 9.5 10.5 7' }),
  ])

/** One `key: value` line, using the host's own detail-row look. */
function factRow(key: string, value: string, testId?: string): ReactElement {
  return h(
    'div',
    { key: `${key}:${value}`, className: 'detailbar__row', 'data-testid': testId },
    h('span', { className: 'detailbar__key' }, key),
    h('span', { className: 'detailbar__val' }, value),
  )
}

function mutedLine(content: string, testId?: string): ReactElement {
  return h(
    'div',
    { key: content, className: 'hint', 'data-testid': testId, style: { lineHeight: 1.7 } },
    content,
  )
}

/**
 * A short, human count: `1.2k` above a thousand, so a status line does not
 * become the widest thing in the bar.
 */
function count(value: number | null): string {
  if (value === null) return '—'
  if (value < 1000) return String(value)
  return `${(value / 1000).toFixed(1)}k`
}

function shortPath(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return trimmed
  return `…\\${parts.slice(-2).join('\\')}`
}

/* --------------------------------------------------------------------------
 * statusbar.right: is this folder indexed?
 * ------------------------------------------------------------------------ */

export function IndexStatusContribution(props: SlotProps) {
  const { folder } = hostProps(props)
  const locale = props.locale
  const { knowledge } = useFolderKnowledge(folder)

  let tone = 'off'
  let label = text(locale, 'index.missing')
  let title = text(locale, 'index.title.missing')
  let state = 'missing'

  if (!knowledge.readable) {
    state = 'browser'
    label = text(locale, 'index.browser')
    title = text(locale, 'index.title.browser')
  } else if (knowledge.indexBuilt) {
    state = knowledge.indexStale ? 'stale' : 'built'
    tone = knowledge.indexStale ? 'warn' : 'ok'
    label = text(locale, 'index.built')
    const parts = [`${count(knowledge.indexDocCount)} 篇文档`, `${count(knowledge.indexTermCount)} 个 term`]
    if (knowledge.indexBuiltAt) parts.push(knowledge.indexBuiltAt)
    title = `${text(locale, 'index.title.built')} · ${parts.join(' · ')}`
    if (knowledge.indexStale) title += ` · ${text(locale, 'knowledge.index.stale')}`
  }

  return h(
    'span',
    {
      'data-testid': 'slot-index-status',
      'data-index-state': state,
      title,
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        marginRight: 10,
        fontSize: 12,
        color: 'var(--wg-text-muted)',
        whiteSpace: 'nowrap',
      },
    },
    h('span', { key: 'dot', className: `shell-dot shell-dot--${tone}`, 'aria-hidden': true }),
    h(
      'span',
      { key: 'icon', style: { display: 'inline-flex', color: 'var(--wg-text-faint)' }, 'aria-hidden': true },
      h(IndexIcon, null),
    ),
    h('span', { key: 'label' }, label),
  )
}

/* --------------------------------------------------------------------------
 * settings.sections: the folder's knowledge base, shown on one settings page
 * ------------------------------------------------------------------------ */

/** The page this section declares, out of the five the dialog ships. */
const KNOWLEDGE_SETTINGS_TAB = 'about'

export function KnowledgeSectionContribution(props: SlotProps) {
  const { folder, tab } = hostProps(props)
  const locale = props.locale
  const { knowledge } = useFolderKnowledge(folder)

  // A contribution declares its page; the host passes whichever page is open.
  if (tab !== KNOWLEDGE_SETTINGS_TAB) return null

  const rows: ReactElement[] = []
  if (folder) rows.push(factRow(text(locale, 'knowledge.folder'), shortPath(folder)))
  rows.push(
    factRow(
      text(locale, 'knowledge.schema'),
      knowledge.schemaVersion === null ? '—' : `v${knowledge.schemaVersion}`,
    ),
  )
  rows.push(factRow(text(locale, 'knowledge.events'), `${count(knowledge.eventCount)} 条`))
  rows.push(factRow(text(locale, 'knowledge.docs'), `${count(knowledge.docCount)} 篇`))
  rows.push(
    factRow(
      text(locale, 'knowledge.index'),
      knowledge.indexBuilt
        ? `${count(knowledge.indexDocCount)} 篇 / ${count(knowledge.indexTermCount)} term${
            knowledge.indexStale ? `（${text(locale, 'knowledge.index.stale')}）` : ''
          }`
        : text(locale, 'knowledge.index.none'),
      'slot-knowledge-index',
    ),
  )
  if (knowledge.indexBuiltAt) {
    rows.push(factRow(text(locale, 'knowledge.index.builtAt'), knowledge.indexBuiltAt))
  }

  let notice: ReactElement | null = null
  if (!knowledge.readable) notice = mutedLine(text(locale, 'knowledge.browser'), 'slot-knowledge-notice')
  else if (!knowledge.initialized) notice = mutedLine(text(locale, 'knowledge.none'), 'slot-knowledge-notice')
  else if (knowledge.projectionNote) {
    notice = mutedLine(`${text(locale, 'knowledge.projection.note')}：${knowledge.projectionNote}`, 'slot-knowledge-notice')
  }

  return h(
    'div',
    {
      'data-testid': 'slot-knowledge-section',
      style: {
        marginTop: 14,
        paddingTop: 10,
        borderTop: '1px solid var(--wg-border)',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
      },
    },
    h(
      'div',
      { key: 'head', className: 'settings__label', style: { marginBottom: 4 } },
      text(locale, 'knowledge.title'),
    ),
    ...rows,
    notice,
    mutedLine(text(locale, 'knowledge.contributed')),
  )
}

/* --------------------------------------------------------------------------
 * assistant.tabs: the knowledge tab
 * ------------------------------------------------------------------------ */

const KnowledgeTabIcon = () =>
  svg([
    h('path', { key: 'a', d: 'M3 3.5h6.5L13 7v5.5H3z' }),
    h('path', { key: 'b', d: 'M5.5 7h5M5.5 9.5h3.5' }),
  ])

/**
 * The tab a manifest-enabled contribution can add to the assistant panel.
 *
 * The label rides on the component as a static, because the registry contract
 * (`name + id + component`) has no label field and `slots.ts` is frozen here.
 * The host reads it defensively and falls back to the contribution id.
 */
export const KnowledgeTabContribution = Object.assign(
  function KnowledgeTabContribution(props: SlotProps) {
    const { folder } = hostProps(props)
    const locale = props.locale
    const { knowledge } = useFolderKnowledge(folder)

    const rows: ReactElement[] = []
    rows.push(
      h(
        'div',
        {
          key: 'head',
          className: 'detailbar__key',
          style: { display: 'flex', alignItems: 'center', gap: 5, marginBottom: 4 },
        },
        h(KnowledgeTabIcon, { key: 'icon' }),
        h('span', { key: 'label' }, text(locale, 'knowledge.tab')),
      ),
    )
    if (folder) rows.push(factRow(text(locale, 'knowledge.tab.folder'), shortPath(folder)))

    if (!knowledge.readable) {
      rows.push(mutedLine(text(locale, 'knowledge.browser'), 'slot-knowledge-tab-notice'))
    } else if (!knowledge.indexBuilt) {
      rows.push(mutedLine(text(locale, 'knowledge.tab.none'), 'slot-knowledge-tab-notice'))
    } else {
      rows.push(
        factRow(text(locale, 'knowledge.tab.index'), `${count(knowledge.indexDocCount)} 篇`, 'slot-knowledge-tab-docs'),
      )
      rows.push(factRow(text(locale, 'knowledge.tab.terms'), count(knowledge.indexTermCount)))
    }

    const recent = knowledge.recentDocs.slice(0, 3)
    rows.push(
      h(
        'div',
        { key: 'recent-head', className: 'detailbar__key', style: { marginTop: 8 } },
        text(locale, 'knowledge.recent'),
      ),
    )
    if (recent.length === 0) {
      rows.push(mutedLine(text(locale, 'knowledge.recent.empty')))
    } else {
      for (const doc of recent) rows.push(mutedLine(shortPath(doc.path), 'slot-knowledge-tab-recent'))
    }

    return h(
      'div',
      {
        'data-testid': 'slot-knowledge-tab',
        style: { display: 'flex', flexDirection: 'column', gap: 2, padding: '10px 12px' },
      },
      ...rows,
    )
  },
  { tabLabel: '知识' },
)

/* --------------------------------------------------------------------------
 * pane.toolbar.actions: scan this folder into its knowledge base
 * ------------------------------------------------------------------------ */

export function IndexBuildContribution(props: SlotProps) {
  const { folder } = hostProps(props)
  const locale = props.locale
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  const bridge = typeof window !== 'undefined' ? window.weave : undefined
  // The scan writes into the folder, so it is only offered where that is real.
  // Without Electron there is no IPC for it: disabled, with the reason in the
  // tooltip rather than a button that silently does nothing.
  const canScan = Boolean(bridge?.runtime?.isElectron && bridge?.ingest?.scan && folder)

  const run = async () => {
    if (!folder || !canScan || busy) return
    setBusy(true)
    setMessage(null)
    try {
      // Scan first (event log + projection), then build the inverted index.
      // Two artifacts on purpose: the scan is what makes the folder's knowledge
      // complete, the index is what makes it searchable. Doing only the first
      // left the status bar honestly reporting "未建索引".
      const result = await scanFolderIntoKnowledge(folder)
      if (!result.ok) {
        setMessage(result.error ?? '扫描失败')
        return
      }
      const scanned = Number(result.scanned) || 0
      const events = Number(result.events) || 0

      const indexResult = await (window.weave?.index?.build?.(folder) ?? Promise.resolve(null))
      if (indexResult?.ok) {
        const docs = Number(indexResult.docCount) || 0
        const terms = Number(indexResult.termCount) || 0
        setMessage(`${text(locale, 'build.done')} ${scanned} 个文件 / ${events} 条事件 · 索引 ${docs} 篇 / ${terms} term`)
      } else {
        // Index failure must not look like success: say what happened.
        setMessage(`${text(locale, 'build.done')} ${scanned} 个文件 / ${events} 条事件；索引未建成：${indexResult?.error ?? '未知原因'}`)
      }
      markKnowledgeChanged()
    } catch (error) {
      setMessage(String((error as Error)?.message ?? error))
    } finally {
      setBusy(false)
    }
  }

  return h(
    'div',
    {
      'data-testid': 'slot-index-build-wrap',
      style: { display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 8 },
    },
    h(
      'button',
      {
        key: 'button',
        type: 'button',
        className: 'iconbtn',
        'data-testid': 'slot-index-build',
        'data-can-scan': canScan ? 'true' : 'false',
        disabled: !canScan || busy,
        title: canScan ? text(locale, 'build.hint.electron') : text(locale, 'build.hint.browser'),
        onClick: () => void run(),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          fontSize: 11,
          padding: '3px 8px',
          whiteSpace: 'nowrap',
          /* 一行图标里夹一个裸文字会像"跑出来的标签"。
           * 给它边框和圆角，读起来才是个控件。 */
          border: '1px solid var(--wg-border)',
          borderRadius: 'var(--wg-radius-sm)',
          color: 'var(--wg-text-muted)',
          background: 'transparent',
        },
      },
      h(BuildIcon, null),
      busy ? text(locale, 'build.busy') : text(locale, 'build.label'),
    ),
    message
      ? h('span', { key: 'msg', style: { fontSize: 11, color: 'var(--wg-text-faint)' } }, message)
      : null,
  )
}

/* --------------------------------------------------------------------------
 * pane.empty: the hint under （空目录）
 * ------------------------------------------------------------------------ */

export function EmptyHintContribution(props: SlotProps) {
  return h(
    'div',
    {
      'data-testid': 'slot-pane-empty-hint',
      style: { fontSize: 12, color: 'var(--wg-text-faint)', lineHeight: 1.7, maxWidth: 360, textAlign: 'center' },
    },
    text(props.locale, 'empty.hint'),
  )
}

/* --------------------------------------------------------------------------
 * detailbar.sections: the hover card's footer
 *
 * The card is `pointer-events: none`, so this is display only on purpose: no
 * button, no link, nothing that would need a click it can never receive.
 * ------------------------------------------------------------------------ */

export function StashHintContribution(props: SlotProps) {
  return h(
    'div',
    {
      'data-testid': 'slot-stash-hint',
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        marginTop: 8,
        paddingTop: 7,
        borderTop: '1px solid var(--wg-border)',
        fontSize: 11,
        color: 'var(--wg-text-faint)',
      },
    },
    h('span', { key: 'icon', style: { display: 'inline-flex' }, 'aria-hidden': true }, h(StashIcon, null)),
    h('span', { key: 'text' }, text(props.locale, 'stash.hint')),
  )
}

/* --------------------------------------------------------------------------
 * The built-in contribution table
 * ------------------------------------------------------------------------ */

export interface BuiltinSlotEntry {
  /** Human label for the plugins page. */
  title: string
  /** Which plugin manifest entry name this component answers to. */
  component: SlotComponent
}

/**
 * `entry` name -> component. A manifest can enable these and nothing else.
 *
 * This table *is* the first-version answer to "how does a manifest contribute
 * UI": the declaration is data, the implementation is shipped with the host.
 */

/* ------------------------------------------------------------------------- *
 * 插件扩展点的两个内置示例
 *
 * 加了 slot 就必须有真实使用者，否则就是死代码 —— 这条原则这一轮之前已经
 * 踩过一次（7 个 slot 里只有 1 个接了宿主）。所以下面两个贡献是真用的：
 *   - `.log` 预览：接管一种宿主本来不认的格式，证明「预览扩展点」通
 *   - 「统计目录条目」：出现在命令面板里，证明「命令扩展点」通
 *
 * 这个文件是 .ts，用 h() 而不是 JSX —— 与其它贡献保持一致。
 * ------------------------------------------------------------------------- */

/** `.log` 预览：行号 + 高亮 WARN/ERROR。宿主本来会显示「不支持预览」。 */
export function LogPreviewContribution(props: SlotProps) {
  const [lines, setLines] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!props.path) return
    let cancelled = false
    void readTextFile(props.path, 64 * 1024).then((result) => {
      if (cancelled) return
      if (!result.ok || !result.text) {
        setError(result.error ?? '读不到日志内容')
        return
      }
      setLines(result.text.split(/\r?\n/).slice(0, 200))
    })
    return () => {
      cancelled = true
    }
  }, [props.path])

  if (error) return h('div', { className: 'preview__empty' }, error)
  if (!lines) return h('div', { className: 'preview__empty' }, '正在读取日志…')

  return h(
    'div',
    { className: 'preview__log', 'data-testid': 'slot-log-preview' },
    lines.map((line, index) => {
      const tone = /ERROR|FATAL/i.test(line) ? 'error' : /WARN/i.test(line) ? 'warn' : ''
      return h(
        'div',
        {
          key: index,
          className: `preview__logline${tone ? ` preview__logline--${tone}` : ''}`,
        },
        h('span', { key: 'no', className: 'preview__logline-no' }, String(index + 1)),
        h('span', { key: 'text' }, line),
      )
    }),
  )
}
;(LogPreviewContribution as unknown as SlotContributionMeta).accepts = ['log']

/** 命令面板里的插件命令：统计当前目录条目数。 */
export function CountEntriesCommandContribution() {
  return null
}
;(CountEntriesCommandContribution as unknown as SlotContributionMeta).command = {
  id: 'plugin.countEntries',
  title: '统计当前目录条目数',
  keywords: ['count', '统计', '条目'],
  // 贡献只负责算，由宿主负责显示 —— 这样贡献组件不需要碰 store，
  // 也不需要知道 store 的内部结构。
  run: ({ folder }) => (folder ? `当前目录：${folder}` : '当前窗格不是文件夹'),
}
export const BUILTIN_SLOT_ENTRIES: Record<string, BuiltinSlotEntry> = {
  'slots/notes.js': { title: '便签入口', component: NotesContribution },
  'slots/index-status.js': { title: '索引状态指示', component: IndexStatusContribution },
  'slots/knowledge-section.js': { title: '知识库设置区块', component: KnowledgeSectionContribution },
  'slots/knowledge-tab.js': { title: '知识页签', component: KnowledgeTabContribution },
  'slots/index-build.js': { title: '建索引按钮', component: IndexBuildContribution },
  'slots/empty-hint.js': { title: '空目录提示', component: EmptyHintContribution },
  'slots/stash-hint.js': { title: '加入暂存区提示', component: StashHintContribution },
  'slots/log-preview.js': { title: '日志预览（插件扩展点示例）', component: LogPreviewContribution },
  'slots/count-command.js': { title: '统计目录条目（插件扩展点示例）', component: CountEntriesCommandContribution },
}

/**
 * The host's own contributions.
 *
 * These are not plugin UI: they are parts of Weave itself that happen to be
 * delivered through the same seam, which is why every one of the seven slots has
 * a real user in a stock install. They are declared like a plugin so there is
 * one code path (`declarations -> entries -> registerSlot`), not two.
 */
export const CORE_PLUGIN_ID = 'weave-core'

const CORE_SLOTS: UiSlotDeclaration[] = [
  { name: 'statusbar.right', entry: 'slots/index-status.js' },
  { name: 'settings.sections', entry: 'slots/knowledge-section.js' },
  { name: 'assistant.tabs', entry: 'slots/knowledge-tab.js' },
  { name: 'pane.toolbar.actions', entry: 'slots/index-build.js' },
  { name: 'pane.empty', entry: 'slots/empty-hint.js' },
  { name: 'detailbar.sections', entry: 'slots/stash-hint.js' },
  { name: 'preview.override', entry: 'slots/log-preview.js' },
  { name: 'palette.commands', entry: 'slots/count-command.js' },
]

export const CORE_DECLARATION: UiPluginDeclaration = { id: CORE_PLUGIN_ID, slots: CORE_SLOTS }

/** What the browser prototype (no Electron bridge) shows by default. */
export const DEFAULT_UI_PLUGINS: readonly UiPluginDeclaration[] = Object.freeze([
  CORE_DECLARATION,
  { id: 'notes-panel', slots: [{ name: 'sidebar.bottom', entry: 'slots/notes.js' }] },
])

export interface UiSlotDeclaration {
  name: SlotName
  entry: string
}

export interface UiPluginDeclaration {
  id: string
  slots: UiSlotDeclaration[]
}

/**
 * Read the `ui` declarations of installed, enabled plugins.
 *
 * The renderer gets the plugin list over IPC; the `ui` block itself is read
 * from the plugin's own `plugin.json` through the existing read-only filesystem
 * bridge (the plugin directory lives under the app's userData, which the bridge
 * already allows). That keeps the manifest the single source of truth without
 * widening the preload surface: if the host later forwards `ui` in the list
 * payload, only this function changes.
 *
 * The core declaration always comes first: those six contributions are Weave's
 * own UI, not a plugin's, so they must not depend on anything being installed.
 */
export async function loadUiPluginDeclarations(): Promise<UiPluginDeclaration[]> {
  const bridge = typeof window !== 'undefined' ? window.weave : undefined
  if (!bridge?.plugins?.list || !bridge.fs?.read) {
    // Browser prototype: no plugin host, so the built-ins are always on.
    return DEFAULT_UI_PLUGINS.slice()
  }

  try {
    const plugins = await bridge.plugins.list()
    const declarations: UiPluginDeclaration[] = [CORE_DECLARATION]
    for (const plugin of Array.isArray(plugins) ? plugins : []) {
      if (!plugin || plugin.valid === false || plugin.enabled === false) continue
      const manifest = await readManifest(String(plugin.dir ?? ''))
      const slots = normalizeSlots(manifest?.ui?.slots)
      if (slots.length > 0) declarations.push({ id: String(plugin.id ?? ''), slots })
    }
    return declarations
  } catch {
    // A broken plugin list must not take the UI down.
    return DEFAULT_UI_PLUGINS.slice()
  }
}

async function readManifest(dir: string): Promise<{ ui?: { slots?: unknown } } | null> {
  const bridge = typeof window !== 'undefined' ? window.weave : undefined
  if (!bridge?.fs?.read || !dir) return null
  const manifestPath = `${dir.replace(/[\\/]+$/, '')}/plugin.json`
  // The read limit is in bytes, not lines: a manifest is small but must arrive
  // whole or JSON.parse rejects it.
  const result = await bridge.fs.read(manifestPath, 64 * 1024)
  if (!result?.ok || typeof result.text !== 'string') return null
  try {
    return JSON.parse(result.text) as { ui?: { slots?: unknown } }
  } catch {
    return null
  }
}

function normalizeSlots(raw: unknown): UiSlotDeclaration[] {
  if (!Array.isArray(raw)) return []
  const slots: UiSlotDeclaration[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const name = String((item as { name?: unknown }).name ?? '')
    const entry = String((item as { entry?: unknown }).entry ?? '')
    if (!isSlotName(name) || !entry) continue
    slots.push({ name: name as SlotName, entry })
  }
  return slots
}

/* --------------------------------------------------------------------------
 * Effect ownership
 *
 * `acquireBuiltinSlots()` is what a SlotHost calls from `useEffect`. The first
 * caller installs; the last disposer uninstalls. A release while the async
 * install is still in flight is handled: the install sees `disposed` and never
 * registers anything, so a fast mount/unmount leaves nothing behind.
 * ------------------------------------------------------------------------ */

interface InstallState {
  count: number
  disposed: boolean
  dispose: (() => void) | null
}

let installState: InstallState | null = null
let installing: Promise<void> | null = null

/**
 * Install the built-in slot contributions and return the disposer that removes
 * them. Refcounted so many hosts share one registration set.
 */
export function acquireBuiltinSlots(): () => void {
  if (!installState) installState = { count: 0, disposed: false, dispose: null }
  const state = installState
  state.count += 1

  if (!state.dispose && !installing) {
    installing = install(state).finally(() => {
      installing = null
    })
  }

  let released = false
  return () => {
    if (released) return
    released = true
    state.count -= 1
    if (state.count > 0) return
    state.disposed = true
    const dispose = state.dispose
    state.dispose = null
    if (installState === state) installState = null
    dispose?.()
  }
}

async function install(state: InstallState): Promise<void> {
  const declarations = await loadUiPluginDeclarations()
  if (state.disposed) return

  const disposers: (() => void)[] = []
  for (const plugin of declarations) {
    for (const slot of plugin.slots) {
      const builtin = BUILTIN_SLOT_ENTRIES[slot.entry]
      // An unknown entry means the manifest asked for code this build does not
      // ship. Skip it rather than fail: a plugin from a newer host must not
      // break this one.
      if (!builtin) continue
      disposers.push(registerSlot(slot.name, `${plugin.id}:${slot.entry}`, builtin.component))
    }
  }
  state.dispose = () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
