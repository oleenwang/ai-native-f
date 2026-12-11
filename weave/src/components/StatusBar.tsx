import '../styles/shell.css'
import SlotHost from './SlotHost'
import { useStoreSnapshot } from '../state/store'
import { currentFolder, type WeaveSlotProps } from '../core/slot-providers'

/** Health tone of a status dot. `ok` is the default, so exceptions stand out. */
export type StatusTone = 'ok' | 'warn' | 'off'

export interface StatusEntry {
  id: string
  label: string
  tone?: StatusTone
  /** Tooltip, when the label is abbreviated. */
  title?: string
  /** Makes the entry a button; omitting it renders static text. */
  onClick?: () => void
}

export interface StatusBarProps {
  /** Whether the assistant panel is currently open. */
  assistantOpen?: boolean
  /** Left-side entry point: opens or closes the DSH assistant. */
  onAssistantClick?: () => void
  /** Entries in the active pane; `null` means "nothing to report". */
  itemCount?: number | null
  selectedCount?: number
  /** Optional size summary of the selection, e.g. "842 KB". */
  sizeLabel?: string
  /** Right-side dots: knowledge base, sites, etc. */
  statuses?: StatusEntry[]
  /** Keyboard reminder shown last on the right. */
  shortcutHint?: string
}

/**
 * Default dots.
 *
 * They start neutral (`off`) instead of claiming a healthy state the shell
 * cannot verify: whoever wires the knowledge base and the site warmer passes
 * real tones in.
 */
const DEFAULT_STATUSES: StatusEntry[] = [
  { id: 'knowledge', label: '知识库', tone: 'off', title: '知识库索引状态' },
  { id: 'sites', label: '站点', tone: 'off', title: '站点预热状态' },
]

/**
 * The bottom status bar.
 *
 * Presentation only: every value is a prop. Left is the assistant entry point
 * (the assistant lives in the bottom-left corner, so its door is there too),
 * middle is what the active pane holds, right is ambient health plus the
 * shortcut reminder.
 *
 * The one exception to "every value is a prop" is the folder handed to the
 * `statusbar.right` slot: the slot is per-pane information, App does not pass a
 * path here, and a contribution must not read the store, so the host reads the
 * active pane itself and passes the path down as a controlled prop.
 */
export default function StatusBar({
  assistantOpen = false,
  onAssistantClick,
  itemCount,
  selectedCount = 0,
  sizeLabel,
  statuses = DEFAULT_STATUSES,
  shortcutHint = 'Ctrl+J 助手',
}: StatusBarProps) {
  const state = useStoreSnapshot()
  const slotProps: WeaveSlotProps = { folder: currentFolder(state.panes, state.activePaneId) }
  // 未知条目数时整段不显示：`— 项` 在小字号下会被读成「一项」，比不显示更糟。
  const itemsText = itemCount == null ? null : `${itemCount} 项`
  const selectionText = selectedCount > 0 ? `选中 ${selectedCount} 项` : '未选中'

  return (
    <footer className="shell-statusbar">
      <button
        type="button"
        className={`shell-statusbar__ai${assistantOpen ? ' shell-statusbar__ai--on' : ''}`}
        aria-label={assistantOpen ? '收起 DSH 助手' : '打开 DSH 助手'}
        aria-expanded={assistantOpen}
        title={assistantOpen ? '收起助手 (Ctrl+J)' : '打开助手 (Ctrl+J)'}
        onClick={onAssistantClick}
      >
        <span className="shell-statusbar__aidot" aria-hidden="true">
          D
        </span>
        DSH
      </button>

      <span className="shell-statusbar__counts" aria-live="polite">
        {itemsText}
        <span className="shell-statusbar__sep" aria-hidden="true">
          {' · '}
        </span>
        {selectionText}
      </span>

      {sizeLabel && <span className="shell-statusbar__hint">{sizeLabel}</span>}

      <span className="shell-statusbar__spacer" />

      <div className="shell-statusbar__right">
        {/* Slot contributions sit before the status dots: they are ambient
            information about the folder, like the dots are about the app. */}
        <SlotHost name="statusbar.right" slotProps={slotProps} />
        {statuses.map((entry) => {
          /* 只有"需要注意"的状态才给圆点。
           *
           * 原来每个状态都配一颗彩点（灰/绿/蓝…），一排四个颜色各异的点
           * 在状态栏右端闪 —— 那是仪表盘的做法，不是状态栏。
           * 正常状态什么都不说，异常才说话。 */
          const dot =
            entry.tone && entry.tone !== 'ok' ? (
              <span className={`shell-dot shell-dot--${entry.tone}`} aria-hidden="true" />
            ) : null
          if (!entry.onClick) {
            return (
              <span key={entry.id} className="shell-statusbar__status" title={entry.title ?? entry.label}>
                {dot}
                {entry.label}
              </span>
            )
          }
          return (
            <button
              key={entry.id}
              type="button"
              className="shell-statusbar__status"
              aria-label={entry.label}
              title={entry.title ?? entry.label}
              onClick={entry.onClick}
            >
              {dot}
              {entry.label}
            </button>
          )
        })}
        <span className="shell-statusbar__hint">{shortcutHint}</span>
      </div>
    </footer>
  )
}
