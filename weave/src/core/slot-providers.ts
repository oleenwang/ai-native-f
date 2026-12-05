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
 */

import {
  createElement as h,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type ReactElement,
} from 'react'
import {
  isSlotName,
  registerSlot,
  type SlotComponent,
  type SlotName,
  type SlotProps,
} from './slots'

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
    fontSize: 11.5,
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
              fontSize: 12.5,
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
export const BUILTIN_SLOT_ENTRIES: Record<string, BuiltinSlotEntry> = {
  'slots/notes.js': { title: '便签入口', component: NotesContribution },
}

/** What the browser prototype (no Electron bridge) shows by default. */
export const DEFAULT_UI_PLUGINS: readonly UiPluginDeclaration[] = Object.freeze([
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
 */
export async function loadUiPluginDeclarations(): Promise<UiPluginDeclaration[]> {
  const bridge = typeof window !== 'undefined' ? window.weave : undefined
  if (!bridge?.plugins?.list || !bridge.fs?.read) {
    // Browser prototype: no plugin host, so the built-ins are always on.
    return DEFAULT_UI_PLUGINS.slice()
  }

  try {
    const plugins = await bridge.plugins.list()
    const declarations: UiPluginDeclaration[] = []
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
