import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { store, useStoreSnapshot } from '../state/store'

/**
 * Staging panel.
 *
 * The staging box in the sidebar only shows a count; this panel is where the
 * held entries are actually inspected, dropped one by one, or pasted into the
 * active folder. It is a transient layer like the context menu, so it reads the
 * store itself and sits above the shell instead of taking layout space from the
 * panes.
 */

function Icon({ children, size = 12 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

const CloseIcon = () => (
  <Icon>
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
  </Icon>
)

const ClipIcon = () => (
  <Icon>
    <path d="M6.4 3.2h3.2v1.6H6.4z" />
    <path d="M5.2 4.4H3.8a1 1 0 0 0-1 1v7.4a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1V5.4a1 1 0 0 0-1-1h-1.4" />
  </Icon>
)

const PasteIcon = () => (
  <Icon>
    <rect x="5" y="2.5" width="6" height="3" rx="1" />
    <path d="M5 4H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1H11" />
  </Icon>
)

export default function StagingPanel() {
  const state = useStoreSnapshot()
  const open = state.stagingOpen
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (ref.current?.contains(event.target as Node)) return
      // The staging box toggles the panel on its own click; closing here would
      // make that click close and immediately reopen it.
      if (target?.closest?.('[data-testid="staging-open"]')) return
      store.setStagingOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') store.setStagingOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!open) return null

  const items = state.staging
  const target = state.panes.find((pane) => pane.id === state.activePaneId)?.files?.path ?? ''
  const copies = items.filter((item) => item.op === 'copy').length
  const moves = items.length - copies

  return (
    <div
      ref={ref}
      className="stagingpanel"
      data-testid="staging-panel"
      role="dialog"
      aria-label="暂存区"
      style={{
        position: 'fixed',
        zIndex: 75,
        left: 12,
        bottom: 'calc(var(--wg-status-h) + 76px)',
        width: 304,
        maxHeight: 'calc(100vh - 200px)',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--wg-bg-raised)',
        border: '1px solid var(--wg-border-strong)',
        borderRadius: 'var(--wg-radius-lg)',
        boxShadow: 'var(--wg-shadow)',
        color: 'var(--wg-text)',
        fontSize: 12.5,
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexShrink: 0,
          padding: '7px 10px 7px 12px',
          borderBottom: '1px solid var(--wg-border)',
        }}
      >
        <span style={{ display: 'inline-flex', flexShrink: 0, color: 'var(--wg-text-muted)' }}>
          <ClipIcon />
        </span>
        <span style={{ flex: 1, minWidth: 0, color: 'var(--wg-text-muted)', fontSize: 11.5 }}>
          暂存区 · <span data-testid="staging-total">{items.length}</span> 项
          {items.length > 0 && (
            <span style={{ color: 'var(--wg-text-faint)' }}>
              （复制 {copies} · 移动 {moves}）
            </span>
          )}
        </span>
        <button
          type="button"
          data-testid="staging-close"
          aria-label="收起暂存区"
          title="收起暂存区"
          onClick={() => store.setStagingOpen(false)}
          style={{
            display: 'grid',
            placeItems: 'center',
            width: 20,
            height: 20,
            flexShrink: 0,
            border: 0,
            borderRadius: 'var(--wg-radius-sm)',
            background: 'none',
            color: 'var(--wg-text-faint)',
            cursor: 'pointer',
          }}
        >
          <CloseIcon />
        </button>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 0' }}>
        {items.length === 0 && (
          <div
            data-testid="staging-empty"
            style={{ padding: '14px 12px', color: 'var(--wg-text-faint)', fontSize: 11.5 }}
          >
            暂存区是空的 — 把文件拖到侧栏底部，或在右键菜单里选「加入暂存区」。
          </div>
        )}
        {items.map((item) => (
          <div
            key={item.path}
            data-testid="staging-item"
            data-path={item.path}
            title={item.path}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              padding: '4px 8px 4px 12px',
            }}
          >
            <span
              aria-hidden="true"
              style={{
                flexShrink: 0,
                padding: '0 5px',
                borderRadius: 3,
                fontSize: 10,
                lineHeight: '15px',
                background: item.op === 'move' ? 'var(--wg-accent-soft)' : 'var(--wg-bg-sunken)',
                color: item.op === 'move' ? 'var(--wg-accent)' : 'var(--wg-text-muted)',
              }}
            >
              {item.op === 'move' ? '移动' : '复制'}
            </span>
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: 12,
              }}
            >
              {item.name}
            </span>
            <button
              type="button"
              data-testid="staging-remove"
              aria-label={`从暂存区移除 ${item.name}`}
              title="移除"
              onClick={() => store.unstagePath(item.path)}
              style={{
                display: 'grid',
                placeItems: 'center',
                width: 18,
                height: 18,
                flexShrink: 0,
                border: 0,
                borderRadius: 'var(--wg-radius-sm)',
                background: 'none',
                color: 'var(--wg-text-faint)',
                cursor: 'pointer',
              }}
            >
              <CloseIcon />
            </button>
          </div>
        ))}
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexShrink: 0,
          padding: '7px 10px',
          borderTop: '1px solid var(--wg-border)',
        }}
      >
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: 'var(--wg-text-faint)',
            fontSize: 10.5,
          }}
          title={target}
        >
          {target ? `当前目录：${target}` : '当前窗格不是文件夹'}
        </span>
        <button
          type="button"
          data-testid="staging-clear"
          aria-label="清空暂存区"
          disabled={items.length === 0}
          onClick={() => store.clearStaging()}
          style={{
            flexShrink: 0,
            height: 24,
            padding: '0 8px',
            border: '1px solid var(--wg-border)',
            borderRadius: 'var(--wg-radius-sm)',
            background: 'none',
            color: 'var(--wg-text-muted)',
            font: 'inherit',
            fontSize: 11.5,
            cursor: items.length ? 'pointer' : 'default',
            opacity: items.length ? 1 : 0.5,
          }}
        >
          清空
        </button>
        <button
          type="button"
          data-testid="staging-paste"
          aria-label="全部粘贴到当前目录"
          title="把暂存的条目复制/移动到当前窗格的目录"
          disabled={items.length === 0 || !target}
          onClick={() => void store.pasteStaging()}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            flexShrink: 0,
            height: 24,
            padding: '0 9px',
            border: '1px solid var(--wg-accent)',
            borderRadius: 'var(--wg-radius-sm)',
            background: 'var(--wg-accent-soft)',
            color: 'var(--wg-text)',
            font: 'inherit',
            fontSize: 11.5,
            cursor: items.length && target ? 'pointer' : 'default',
            opacity: items.length && target ? 1 : 0.5,
          }}
        >
          <PasteIcon />
          全部粘贴
        </button>
      </div>
    </div>
  )
}
