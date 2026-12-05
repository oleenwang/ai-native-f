import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { store, useStoreSnapshot } from '../state/store'

/**
 * Tag picker.
 *
 * A floating panel opened from the file row's right-click menu. It is a
 * *toggle* surface, not a form: clicking a label attaches or detaches it and
 * the panel stays open, so marking a file with three tags is three clicks and
 * one Escape. New labels are created inline because the moment a user thinks
 * "this needs a fourth tag" is exactly the moment they are looking at this
 * panel.
 *
 * It reads the store directly, like the context menu does: an overlay has no
 * meaningful parent to receive props from.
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

const CheckIcon = () => (
  <Icon>
    <path d="M3.2 8.4 6.4 11.6 12.8 4.6" />
  </Icon>
)

const TagGlyph = () => (
  <Icon>
    <path d="M2.5 8.5V3h5.5l5 5-5.5 5.5z" />
    <circle cx="5.5" cy="6" r="1" />
  </Icon>
)

export default function TagPicker() {
  const state = useStoreSnapshot()
  const menu = state.tagMenu
  const ref = useRef<HTMLDivElement>(null)
  const [draft, setDraft] = useState('')

  // A fresh target starts with an empty "new tag" field.
  useEffect(() => {
    setDraft('')
  }, [menu?.path])

  // Click outside or Escape closes it; the panel never traps the pointer.
  useEffect(() => {
    if (!menu) return
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) store.setTagMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') store.setTagMenu(null)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  if (!menu) return null

  const assigned = state.tagAssignments[menu.path] ?? []

  const createTag = () => {
    const name = draft.trim()
    if (!name) return
    const tag = store.addTag(name)
    store.toggleFileTag(menu.path, tag.id)
    setDraft('')
  }

  return (
    <div
      ref={ref}
      className="tagpicker"
      data-testid="tagpicker"
      role="dialog"
      aria-label={`给 ${menu.name} 打标签`}
      style={{
        position: 'fixed',
        zIndex: 76,
        width: 240,
        left: Math.max(8, Math.min(menu.x, window.innerWidth - 248)),
        top: Math.max(8, Math.min(menu.y, window.innerHeight - 300)),
        padding: '6px 0 4px',
        background: 'var(--wg-bg-raised)',
        border: '1px solid var(--wg-border-strong)',
        borderRadius: 'var(--wg-radius-md)',
        boxShadow: 'var(--wg-shadow)',
        color: 'var(--wg-text)',
        fontSize: 12.5,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '2px 12px 6px',
          color: 'var(--wg-text-muted)',
          fontSize: 11.5,
          borderBottom: '1px solid var(--wg-border)',
        }}
      >
        <span style={{ display: 'inline-flex', flexShrink: 0 }}>
          <TagGlyph />
        </span>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={menu.name}
        >
          {menu.name}
        </span>
        <span style={{ flexShrink: 0, color: 'var(--wg-text-faint)', fontSize: 10.5 }}>
          {assigned.length} 个标签
        </span>
      </div>

      <div style={{ maxHeight: 196, overflowY: 'auto', padding: '4px 0' }}>
        {state.tags.length === 0 && (
          <div style={{ padding: '4px 12px', color: 'var(--wg-text-faint)' }}>还没有标签</div>
        )}
        {state.tags.map((tag) => {
          const on = assigned.includes(tag.id)
          return (
            <button
              key={tag.id}
              type="button"
              data-tag-id={tag.id}
              data-tag-name={tag.name}
              data-tag-on={on ? '1' : '0'}
              aria-pressed={on}
              aria-label={`${on ? '移除标签' : '添加标签'}：${tag.name}`}
              onClick={() => store.toggleFileTag(menu.path, tag.id)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                padding: '5px 12px',
                border: 0,
                background: on ? 'var(--wg-accent-soft)' : 'none',
                color: on ? 'var(--wg-text)' : 'var(--wg-text-muted)',
                font: 'inherit',
                fontSize: 12.5,
                textAlign: 'left',
                cursor: 'pointer',
              }}
            >
              <span
                aria-hidden="true"
                style={{ width: 8, height: 8, borderRadius: 2, background: tag.color, flexShrink: 0 }}
              />
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {tag.name}
              </span>
              {on && (
                <span style={{ display: 'inline-flex', flexShrink: 0, color: 'var(--wg-accent)' }}>
                  <CheckIcon />
                </span>
              )}
            </button>
          )
        })}
      </div>

      <div style={{ height: 1, background: 'var(--wg-border)', margin: '2px 0 4px' }} />

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '2px 10px 4px' }}>
        <input
          data-testid="tagpicker-input"
          aria-label="新标签名"
          placeholder="新标签名…"
          value={draft}
          spellCheck={false}
          title="输入后回车新建并打上"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              createTag()
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              store.setTagMenu(null)
            }
          }}
          style={{
            flex: 1,
            minWidth: 0,
            height: 24,
            padding: '0 7px',
            boxSizing: 'border-box',
            background: 'var(--wg-bg-sunken)',
            border: '1px solid var(--wg-border)',
            borderRadius: 'var(--wg-radius-sm)',
            color: 'var(--wg-text)',
            font: 'inherit',
            fontSize: 12,
            outline: 'none',
          }}
        />
        <button
          type="button"
          data-testid="tagpicker-create"
          aria-label="新建标签并打上"
          disabled={!draft.trim()}
          onClick={createTag}
          style={{
            flexShrink: 0,
            height: 24,
            padding: '0 9px',
            border: '1px solid var(--wg-accent)',
            borderRadius: 'var(--wg-radius-sm)',
            background: 'var(--wg-accent-soft)',
            color: 'var(--wg-text)',
            font: 'inherit',
            fontSize: 11.5,
            cursor: draft.trim() ? 'pointer' : 'default',
            opacity: draft.trim() ? 1 : 0.5,
          }}
        >
          新建
        </button>
      </div>

      <div style={{ padding: '2px 12px 0', fontSize: 10.5, color: 'var(--wg-text-faint)' }}>
        点击标签切换 · Esc 关闭
      </div>
    </div>
  )
}
