import { useRef, useState } from 'react'
import type { DragEvent, ReactNode } from 'react'
import SlotHost from './SlotHost'
import '../styles/shell.css'

/** The three shapes the navigation sidebar can take (mockup-6-sidebar.html). */
export type SidebarState = 'expanded' | 'rail' | 'hidden'

export interface SidebarItem {
  id: string
  label: string
  icon: ReactNode
  count?: number
  active?: boolean
  /** Tooltip; falls back to the label. */
  title?: string
  /** Absolute path this item points at, when it is a drop target. */
  dropPath?: string
  onClick?: () => void
}

export interface SidebarGroup {
  id: string
  title: string
  /** Defaults to true: every mockup group has a chevron. */
  collapsible?: boolean
  count?: number
  /** 点「+」后在内联输入框里提交的名称。 */
  onAdd?: (value: string) => void
  /** 内联输入框的占位文字。 */
  addPlaceholder?: string
  /** Group contributed by a plugin, marked with a 插件 tag. */
  plugin?: boolean
  items: SidebarItem[]
}

export interface SidebarProps {
  state: SidebarState
  groups: SidebarGroup[]
  /** Plugin-contributed groups; rendered after `groups` with the 插件 tag. */
  pluginGroups?: SidebarGroup[]
  /** Controlled collapse map: groupId -> collapsed. Missing ids are expanded. */
  collapsed?: Record<string, boolean>
  onToggleGroup?: (groupId: string) => void
  /** Advance expanded -> rail -> hidden. Omit to make the toggle inert. */
  onCycleState?: () => void
  onSearch?: () => void
  /** A file dropped on a specific sidebar item: (itemId, payload). */
  onItemDrop?: (item: SidebarItem, payload: string[]) => void
  /**
   * Staging area at the bottom: receives the paths or text dropped on it.
   *
   * `op` is what the drop should do later — copy by default, move when Shift is
   * held, which is the convention every file manager trains users on.
   */
  onStagingDrop?: (payload: string[], op: StagingOp) => void
  /** Number of staged items, shown as a badge on the staging box. */
  stagingCount?: number
  /** Whether the staging panel is open; drives `aria-expanded`. */
  stagingOpen?: boolean
  /** Clicking the staging area opens the panel. Omit to make it inert. */
  onStagingClick?: () => void
  stagingLabel?: string
}

/*
 * Duplicated from state/staging.ts for the same reason DRAG_MIME is duplicated
 * just below: the shell component stays free of store imports.
 */
export type StagingOp = 'copy' | 'move'

/*
 * Mirrors DRAG_MIME in Pane.tsx. It is duplicated rather than imported so this
 * shell component never depends on a pane implementation.
 */
const WEAVE_DRAG_MIME = 'application/x-weave-path'

/* ---------- Icons ----------
 * Inline, 16px, stroke-width 1.3: the same line vocabulary as Pane.tsx. Sized
 * by CSS so one glyph works in the sidebar and the status bar.
 * ------------------------------------------------------------------------ */

type IconProps = { className?: string }

function Svg({ className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

const ChevronDownIcon = () => (
  <Svg className="shell-sgroup__chev">
    <path d="M4 6.5l4 4 4-4" />
  </Svg>
)

const ChevronLeftIcon = () => (
  <Svg>
    <path d="M9.5 3L4.5 8l5 5" />
  </Svg>
)

const ChevronRightIcon = () => (
  <Svg>
    <path d="M6.5 3l5 5-5 5" />
  </Svg>
)

const PlusIcon = () => (
  <Svg>
    <path d="M8 3.5v9M3.5 8h9" />
  </Svg>
)

const SearchIcon = () => (
  <Svg>
    <circle cx="7" cy="7" r="4.5" />
    <path d="M10.5 10.5L14 14" />
  </Svg>
)

const StagingIcon = () => (
  <Svg>
    <path d="M2 10.5V13a1 1 0 001 1h10a1 1 0 001-1v-2.5" />
    <path d="M8 2v8M5 7l3 3 3-3" />
  </Svg>
)

/**
 * Ready-made glyphs for the items the shell is wired with, so callers do not
 * reach for emoji. Any `ReactNode` works for `SidebarItem.icon`.
 */
export const sidebarIcons: Record<string, ReactNode> = {
  star: (
    <Svg>
      <path d="M8 2l1.8 3.7 4 .6-2.9 2.8.7 4L8 11.2 4.4 13l.7-4L2.2 6.3l4-.6z" />
    </Svg>
  ),
  folder: (
    <Svg>
      <path d="M2 5.5h12v7a1 1 0 01-1 1H3a1 1 0 01-1-1v-7z" />
      <path d="M2 5.5l1.6-2.2h3.2l1.2 1.4h4.4" />
    </Svg>
  ),
  globe: (
    <Svg>
      <circle cx="8" cy="8" r="6" />
      <path d="M2 8h12" />
    </Svg>
  ),
  workspace: (
    <Svg>
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M6 3v10" />
    </Svg>
  ),
  tag: (
    <Svg>
      <path d="M2.5 8.5V3h5.5l5 5-5.5 5.5z" />
      <circle cx="5.5" cy="6" r="1" />
    </Svg>
  ),
  chart: (
    <Svg>
      <path d="M4 12V5M8 12V3M12 12V8" />
    </Svg>
  ),
  table: (
    <Svg>
      <rect x="2.5" y="3.5" width="11" height="9" rx="1.2" />
      <path d="M2.5 7h11M6.5 7v5.5" />
    </Svg>
  ),
  disk: (
    <Svg>
      <rect x="2" y="4" width="12" height="8" rx="1.2" />
      <circle cx="8" cy="8" r="1.6" />
    </Svg>
  ),
  user: (
    <Svg>
      <circle cx="8" cy="8" r="6" />
      <circle cx="8" cy="8" r="2" />
    </Svg>
  ),
}

/* ---------- Drop payload helpers ---------- */

/** True when a drag carries something the staging area can take. */
function hasDropPayload(data: DataTransfer): boolean {
  const types = Array.from(data.types)
  return types.includes(WEAVE_DRAG_MIME) || types.includes('text/uri-list') || types.includes('text/plain')
}

/**
 * Pull the payload out of a drop.
 *
 * Drag data can only be read after the drop, so the hover state is decided from
 * `dataTransfer.types` and the value is read here. Paths arrive over the
 * internal mime; a URL or a folder dragged in from outside falls back to text.
 */
function readDropPayload(data: DataTransfer): string[] {
  const values: string[] = []
  const push = (raw: string) => {
    const value = raw.trim()
    if (!value || value.startsWith('#')) return
    if (!values.includes(value)) values.push(value)
  }

  push(data.getData(WEAVE_DRAG_MIME))
  for (const type of ['text/uri-list', 'text/plain']) {
    const text = data.getData(type)
    if (!text) continue
    for (const line of text.split(/\r?\n/)) push(line)
  }
  return values
}

function cycleLabel(state: SidebarState): string {
  if (state === 'expanded') return '折叠侧栏为图标栏'
  if (state === 'rail') return '隐藏侧栏'
  return '展开侧栏'
}

/**
 * The navigation sidebar.
 *
 * Pure presentation: it never reads a store. Groups, items, the active item and
 * the collapsed set all arrive as props, so the same component renders user
 * navigation and plugin-contributed groups without knowing the difference.
 */
export default function Sidebar({
  state,
  groups,
  pluginGroups = [],
  collapsed = {},
  onToggleGroup,
  onCycleState,
  onSearch,
  onItemDrop,
  onStagingDrop,
  stagingCount = 0,
  stagingOpen = false,
  onStagingClick,
  stagingLabel = '暂存区 — 拖文件到这里',
}: SidebarProps) {
  const [stagingActive, setStagingActive] = useState(false)
  /* 内联添加框。
   *
   * 原来「标签」的 + 用 window.prompt —— Electron 里根本没有 prompt，点了没反应，
   * 用户以为功能不存在。「收藏」「工作区」更彻底：分组只在非空时才渲染，所以
   * 新装的应用里它们连影子都没有，更没有地方点 +。
   * 这里改成：点 + 在分组里就地出现一个输入框，Enter 提交、Esc 取消。 */
  const [addingId, setAddingId] = useState<string | null>(null)
  const [addValue, setAddValue] = useState('')
  // dragleave fires for every child the pointer crosses; a depth counter keeps
  // the highlight from flickering while dragging across the contents.
  const dragDepth = useRef(0)

  const rail = state === 'rail'
  // In rail mode there is no room for group headings, so a collapsed group
  // would look like an empty gap: every group shows its icons instead.
  const isCollapsed = (group: SidebarGroup) => !rail && Boolean(collapsed[group.id])

  const allGroups = [...groups, ...pluginGroups]

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!onStagingDrop) return
    if (!hasDropPayload(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    // The drop is only delivered when the requested effect is one the drag
    // source allows, and an in-app row only allows 'move'. Shift still decides
    // what the staged item will do later; this is the hover cursor.
    const allowed = event.dataTransfer.effectAllowed
    event.dataTransfer.dropEffect =
      allowed === 'move' || allowed === 'linkMove'
        ? 'move'
        : allowed === 'copy'
          ? 'copy'
          : event.shiftKey
            ? 'move'
            : 'copy'
    dragDepth.current += 1
    if (!stagingActive) setStagingActive(true)
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!onStagingDrop) return
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    const related = event.relatedTarget as Node | null
    if (dragDepth.current === 0 || !related || !event.currentTarget.contains(related)) {
      dragDepth.current = 0
      setStagingActive(false)
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!onStagingDrop) return
    const payload = readDropPayload(event.dataTransfer)
    dragDepth.current = 0
    setStagingActive(false)
    if (!payload.length) return
    event.preventDefault()
    event.stopPropagation()
    onStagingDrop(payload, event.shiftKey ? 'move' : 'copy')
  }

  if (state === 'hidden') {
    // A zero-width sidebar with focusable children would still be reachable by
    // Tab, which is worse than not rendering it. `visibility: hidden` in
    // shell.css keeps the box measurable at 0 while removing it from the a11y
    // tree and the tab order.
    return <aside className="shell-sidebar shell-sidebar--hidden" aria-hidden="true" />
  }

  return (
    <aside className={`shell-sidebar shell-sidebar--${state}`} aria-label="侧栏">
      <div className="shell-sidebar__top">
        <button
          type="button"
          className="shell-sidebar__toggle"
          aria-label={cycleLabel(state)}
          title={cycleLabel(state)}
          onClick={onCycleState}
          disabled={!onCycleState}
        >
          {rail ? <ChevronRightIcon /> : <ChevronLeftIcon />}
        </button>
        <button type="button" className="shell-sidebar__search" aria-label="搜索文件" onClick={onSearch}>
          <SearchIcon />
          <span className="shell-sidebar__searchlabel">搜索</span>
        </button>
      </div>

      <div className="shell-sidebar__scroll">
        {allGroups.map((group) => {
          const open = !isCollapsed(group)
          const collapsible = group.collapsible !== false
          return (
            <div
              key={group.id}
              className={`shell-sgroup${group.plugin ? ' shell-sgroup--plugin' : ''}${
                collapsible && !open ? ' shell-sgroup--collapsed' : ''
              }`}
            >
              <div className="shell-sgroup__head">
                {collapsible ? (
                  <button
                    type="button"
                    className="shell-sgroup__toggle"
                    aria-expanded={open}
                    aria-label={`${group.title}分组：${open ? '折叠' : '展开'}`}
                    onClick={() => onToggleGroup?.(group.id)}
                  >
                    <ChevronDownIcon />
                    <span className="shell-sgroup__title">{group.title}</span>
                    {group.plugin && <span className="shell-sgroup__tag">插件</span>}
                    {group.count !== undefined && <span className="shell-sgroup__count">{group.count}</span>}
                  </button>
                ) : (
                  <div className="shell-sgroup__toggle shell-sgroup__toggle--static">
                    <span className="shell-sgroup__title">{group.title}</span>
                    {group.plugin && <span className="shell-sgroup__tag">插件</span>}
                    {group.count !== undefined && <span className="shell-sgroup__count">{group.count}</span>}
                  </div>
                )}
                {group.onAdd && (
                  <button
                    type="button"
                    className="shell-sgroup__add"
                    aria-label={`向「${group.title}」添加`}
                    title={`向「${group.title}」添加`}
                    onClick={() => {
                      if (addingId === group.id) {
                        setAddingId(null)
                        setAddValue('')
                        return
                      }
                      setAddingId(group.id)
                      setAddValue('')
                    }}
                  >
                    <PlusIcon />
                  </button>
                )}
              </div>

              {open && addingId === group.id && (
                <div className="shell-sgroup__body">
                  <input
                    className="shell-addinput"
                    autoFocus
                    value={addValue}
                    placeholder={group.addPlaceholder ?? `新${group.title}名称`}
                    aria-label={group.addPlaceholder ?? `新${group.title}名称`}
                    onChange={(event) => setAddValue(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        setAddingId(null)
                        setAddValue('')
                        return
                      }
                      if (event.key === 'Enter') {
                        const value = addValue.trim()
                        if (!value) return
                        group.onAdd?.(value)
                        setAddingId(null)
                        setAddValue('')
                      }
                    }}
                  />
                </div>
              )}

              {open && group.items.length > 0 && (
                <div className="shell-sgroup__body">
                  {group.items.map((item) => {
                    // Every item that points at a folder is a drop target, so a
                    // file can be moved into a sidebar folder without opening
                    // the destination first.
                    const dropProps = onItemDrop
                      ? {
                          onDragOver: (event: DragEvent<HTMLButtonElement>) => {
                            if (!event.dataTransfer.types.includes(WEAVE_DRAG_MIME)) return
                            event.preventDefault()
                            event.stopPropagation()
                            event.dataTransfer.dropEffect = 'move'
                          },
                          onDrop: (event: DragEvent<HTMLButtonElement>) => {
                            if (!event.dataTransfer.types.includes(WEAVE_DRAG_MIME)) return
                            event.preventDefault()
                            event.stopPropagation()
                            const raw = event.dataTransfer.getData(WEAVE_DRAG_MIME)
                            if (!raw) return
                            onItemDrop(item, [raw])
                          },
                        }
                      : {}
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`shell-item${item.active ? ' shell-item--active' : ''}`}
                        aria-label={item.label}
                        aria-current={item.active ? 'page' : undefined}
                        title={item.title ?? item.label}
                        onClick={item.onClick}
                        {...dropProps}
                      >
                        <span className="shell-item__icon">{item.icon}</span>
                        <span className="shell-item__label">{item.label}</span>
                        {item.count !== undefined && (
                          <span className="shell-item__count">{item.count}</span>
                        )}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* A plugin's UI contribution is a component rendered here, in the host's
          tree, so it inherits the theme tokens instead of living in an iframe. */}
      <SlotHost name="sidebar.bottom" slotProps={{ compact: rail }} />

      <div
        className={`shell-staging${stagingActive ? ' shell-staging--on' : ''}`}
        role="group"
        aria-label={stagingCount ? `暂存区：${stagingCount} 项，可拖入文件` : '暂存区：把文件拖到这里'}
        title={stagingCount ? `暂存区 · ${stagingCount} 项` : stagingLabel}
        onDragOver={onDragOver}
        onDragEnter={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {/* The drop target is the box; the button is the way in for a keyboard
            or a click, since a bare div cannot be focused. */}
        <button
          type="button"
          className="shell-staging__open"
          data-testid="staging-open"
          aria-label={stagingCount ? `暂存区：${stagingCount} 项，点击展开` : '暂存区：点击展开'}
          aria-expanded={onStagingClick ? stagingOpen : undefined}
          title={stagingLabel}
          onClick={onStagingClick}
          disabled={!onStagingClick}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            flex: 1,
            minWidth: 0,
            padding: 0,
            border: 0,
            background: 'none',
            color: 'inherit',
            font: 'inherit',
            textAlign: 'left',
            cursor: onStagingClick ? 'pointer' : 'default',
          }}
        >
          <StagingIcon />
          <span className="shell-staging__label">{stagingLabel}</span>
          {/* In rail mode there is no width for a badge; the tooltip keeps the
              count reachable there. */}
          {!rail && stagingCount > 0 && (
            <span
              className="shell-staging__count"
              data-testid="staging-count"
              aria-hidden="true"
              style={{
                flexShrink: 0,
                marginLeft: 'auto',
                minWidth: 16,
                padding: '0 5px',
                borderRadius: 999,
                background: 'var(--wg-accent)',
                color: 'var(--wg-accent-text)',
                fontSize: 11,
                lineHeight: '14px',
                textAlign: 'center',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {stagingCount}
            </span>
          )}
        </button>
      </div>
    </aside>
  )
}
