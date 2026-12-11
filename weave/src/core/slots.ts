/**
 * Slot registry: the seam that lets a plugin contribute UI without an iframe.
 *
 * Why a registry and not a webview: a separate HTML document cannot inherit the
 * host's theme tokens or locale, so it always looks foreign. A contribution
 * here is a React component rendered inside the host's own tree, which means
 * `var(--wg-*)` and the host's text catalog apply unchanged.
 *
 * The registry itself is module level (there is one UI), but *owning* a
 * registration is an effect: `registerSlot` returns a disposer and callers must
 * call it on unmount. That is the same contract DSH uses, and it is what keeps
 * a closed panel from leaving DOM or listeners behind.
 *
 * A contribution never receives the store. It gets controlled props
 * (`SlotProps`) only, so it cannot reach past the host's public surface.
 */

import { createElement, type ComponentType } from 'react'

export const SLOT_NAMES = [
  'pane.toolbar.actions',
  'pane.empty',
  'sidebar.bottom',
  'statusbar.right',
  'assistant.tabs',
  'settings.sections',
  'detailbar.sections',
  /* 下面两个是借鉴 Pulse 的插件 SDK 补的扩展点。
   *
   * Pulse 的插件能覆盖「命令、界面、预览、后台任务、设置页、文件服务」六类；
   * 我们原来只有「界面」（上面七个 slot）和「能力工具」（MCP 子进程）。
   * 缺的两类里，命令和预览最影响可用性 —— 没有它们，插件无法让用户"用起来"，
   * 只能往界面角落塞东西。 */
  'preview.override',
  'palette.commands',
] as const

export type SlotName = (typeof SLOT_NAMES)[number]

/**
 * Props every contribution receives.
 *
 * Deliberately tiny: an id and two display hints. If a contribution needs more
 * state, the host has to grow the prop — a plugin cannot reach into app state.
 */
export interface SlotProps {
  /** The pane this host belongs to, when the slot is per-pane. */
  paneId?: string
  /** preview.override 用：正在预览的文件名、路径与扩展名。 */
  fileName?: string
  path?: string
  ext?: string
  /** 当前目录（宿主选择公开的）。贡献者拿不到整个 store，只能看到这个。 */
  folder?: string
  /** The host is narrow (sidebar rail), so the contribution may drop its label. */
  compact?: boolean
  /**
   * Host-provided text catalog. The prototype is zh-CN only, so hosts pass
   * nothing today; the interface exists so localisation does not need a
   * breaking change later.
   */
  locale?: Readonly<Record<string, string>>
}

export type SlotComponent = ComponentType<SlotProps>

export interface SlotContribution {
  readonly name: SlotName
  readonly id: string
  readonly component: SlotComponent
}

type Listener = () => void

/** Contributions per slot, in registration order. */
const registry = new Map<SlotName, readonly SlotContribution[]>()
/** Subscribers: `useSyncExternalStore` in SlotHost, plus the plugins page. */
const listeners = new Set<Listener>()
/**
 * Cached snapshots. `useSyncExternalStore` compares by reference, so the same
 * unchanged registry must hand back the same array or React re-renders forever.
 */
const snapshots = new Map<SlotName, readonly SlotContribution[]>()
const EMPTY: readonly SlotContribution[] = Object.freeze([])

function notify(): void {
  snapshots.clear()
  // Copy first: a listener may unsubscribe while we iterate.
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // One broken subscriber must not stop the rest from updating.
    }
  }
}

export function isSlotName(name: string): name is SlotName {
  return (SLOT_NAMES as readonly string[]).includes(name)
}

/**
 * Register one contribution.
 *
 * @returns a disposer. Calling it twice is harmless; after it runs the
 *          contribution is gone from the slot and subscribers are notified.
 * @throws on an unknown slot name or a duplicate id, which are programmer
 *         errors — failing loudly beats a contribution silently not rendering.
 */
export function registerSlot(
  name: SlotName | string,
  id: string,
  component: SlotComponent,
): () => void {
  if (!isSlotName(name)) throw new Error(`未知的 Slot：${name}`)
  if (!String(id ?? '').trim()) throw new Error(`Slot ${name} 的贡献缺少 id`)
  if (typeof component !== 'function') throw new Error(`Slot ${name} 的贡献 ${id} 不是组件`)

  const slot = name as SlotName
  const current = registry.get(slot) ?? EMPTY
  if (current.some((contribution) => contribution.id === id)) {
    throw new Error(`Slot ${slot} 已存在同 id 的贡献：${id}`)
  }

  const contribution: SlotContribution = { name: slot, id, component }
  registry.set(slot, [...current, contribution])
  notify()

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const list = registry.get(slot)
    if (!list) return
    const next = list.filter((entry) => entry !== contribution)
    if (next.length > 0) registry.set(slot, next)
    else registry.delete(slot)
    notify()
  }
}

/** Subscribe to any registry change. Returns an unsubscribe function. */
export function subscribeSlots(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Current contributions for a slot, in registration order.
 *
 * The array identity is stable until the registry actually changes; that is a
 * requirement of `useSyncExternalStore`, not an optimisation.
 */
export function getSlotSnapshot(name: SlotName | string): readonly SlotContribution[] {
  const slot = name as SlotName
  const cached = snapshots.get(slot)
  if (cached) return cached
  const list = registry.get(slot) ?? EMPTY
  snapshots.set(slot, list)
  return list
}

/** Flat list for the plugins page: which slot has which contributions. */
export function listSlotContributions(): { name: SlotName; id: string }[] {
  const rows: { name: SlotName; id: string }[] = []
  for (const name of SLOT_NAMES) {
    for (const contribution of registry.get(name) ?? EMPTY) {
      rows.push({ name, id: contribution.id })
    }
  }
  return rows
}

/** How many contributions a slot currently has (used by tests and the page). */
export function slotContributionCount(name: SlotName | string): number {
  return (registry.get(name as SlotName) ?? EMPTY).length
}

/* --------------------------------------------------------------------------
 * Debug seam
 *
 * Mirrors `window.__weaveRegistry` (the action table) and `__weaveRunAction`:
 * a fixed, read-mostly surface the acceptance script can drive over CDP. It
 * exposes the slot registry only — never the store, never app state.
 * ------------------------------------------------------------------------ */

export interface SlotsDebugApi {
  names: readonly SlotName[]
  register(name: string, id: string, component: SlotComponent): () => void
  /** Register a throwaway probe component; the acceptance script's fixture. */
  probe(name: string, id: string, text: string): () => void
  contributions(name: string): string[]
  count(name: string): number
}

function createProbe(text: string): SlotComponent {
  const Probe = () =>
    createElement(
      'div',
      {
        className: 'wg-slot-probe',
        'data-slot-probe': text,
        // A token, so a probe inherits the host theme like a real contribution.
        style: { color: 'var(--wg-text)', fontSize: 11 },
      },
      text,
    )
  return Probe
}

const debugApi: SlotsDebugApi = {
  names: SLOT_NAMES,
  register: (name, id, component) => registerSlot(name, id, component),
  probe: (name, id, text) => registerSlot(name, id, createProbe(text)),
  contributions: (name) => getSlotSnapshot(name).map((contribution) => contribution.id),
  count: (name) => slotContributionCount(name),
}

declare global {
  interface Window {
    __weaveSlots?: SlotsDebugApi
  }
}

if (typeof window !== 'undefined') {
  window.__weaveSlots = debugApi
}

/**
 * 贡献可以挂在组件上的静态元数据。
 *
 * 为什么放在组件上而不是注册参数里：注册表已经验收过（`registerSlot(name, id,
 * component)`），加参数会动到契约；而静态属性是纯增量，老贡献不受影响。
 *
 * - `accepts`：这个贡献接管哪些扩展名（`preview.override` 用）。
 * - `command`：往命令面板加一条命令（`palette.commands` 用）。
 */
export interface SlotContributionMeta {
  accepts?: string[]
  /** un 返回一句话由宿主显示 —— 贡献组件不碰 store，宿主负责反馈。 */
  command?: {
    id: string
    title: string
    keywords?: string[]
    run: (context: { folder?: string }) => string | void
  }
}

function metaOf(contribution: SlotContribution): SlotContributionMeta {
  return (contribution.component as unknown as SlotContributionMeta) ?? {}
}

/** 有没有贡献声明要接管这个扩展名。 */
export function slotAccepts(name: SlotName, extension: string): boolean {
  const ext = extension.replace(/^\./, '').toLowerCase()
  return getSlotSnapshot(name).some((contribution) =>
    (metaOf(contribution).accepts ?? []).some((item) => item.replace(/^\./, '').toLowerCase() === ext),
  )
}

/** 命令面板要额外列出的命令。 */
export function slotCommands(name: SlotName): {
  id: string
  title: string
  keywords?: string[]
  run: (context: { folder?: string }) => string | void
}[] {
  return getSlotSnapshot(name)
    .map((contribution) => metaOf(contribution).command)
    .filter((command): command is NonNullable<typeof command> => Boolean(command))
}