import { useEffect, useMemo, useRef, useState } from 'react'
import { store } from '../state/store'
import { ActionRegistry } from '../core/actions'
import { groupSpec, groupOf } from '../core/permissions'

/**
 * Command palette.
 *
 * Searches the same action table the menus, the keyboard and the assistant
 * use, so an action registered once shows up here automatically.
 */
export default function CommandPalette() {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const [actions, setActions] = useState<ReturnType<ActionRegistry['list']>>([])

  useEffect(() => {
    const reg = (window as never as { __weaveRegistry?: ActionRegistry }).__weaveRegistry
    if (reg) {
      setActions(reg.list())
      inputRef.current?.focus()
    }
  }, [])

  const results = useMemo(() => {
    if (!query.trim()) return actions
    const text = query.trim().toLowerCase()
    return actions.filter((def) =>
      [def.id, def.title, ...(def.keywords ?? [])].join(' ').toLowerCase().includes(text),
    )
  }, [actions, query])

  useEffect(() => {
    setIndex(0)
  }, [query])

  const run = (id: string) => {
    store.setCommandPalette(false)
    const reg = (window as never as { __weaveRegistry?: ActionRegistry }).__weaveRegistry
    const def = reg?.get(id)
    if (!def) return
    void def.run({}, store.context())
  }

  return (
    <div className="palette__scrim" onMouseDown={() => store.setCommandPalette(false)}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="palette__input"
          placeholder="搜索命令…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setIndex((i) => Math.min(i + 1, results.length - 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setIndex((i) => Math.max(i - 1, 0))
            } else if (e.key === 'Enter') {
              const target = results[index]
              if (target) run(target.id)
            } else if (e.key === 'Escape') {
              store.setCommandPalette(false)
            }
          }}
        />
        <div className="palette__list">
          {results.map((def, i) => {
            const group = groupOf(def.risk)
            return (
              <button
                key={def.id}
                className={`palette__row${i === index ? ' palette__row--active' : ''}`}
                onMouseEnter={() => setIndex(i)}
                onClick={() => run(def.id)}
              >
                <span className="palette__title">{def.title}</span>
                <span className="palette__group">{groupSpec(group).label}</span>
                <span className="palette__id">{def.id}</span>
              </button>
            )
          })}
          {results.length === 0 && (
            <div className="palette__row" style={{ color: 'var(--wg-text-faint)' }}>
              没有匹配的命令
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
