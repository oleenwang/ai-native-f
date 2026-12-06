import { useEffect, useMemo, useRef, useState } from 'react'
import { store } from '../state/store'
import { ActionRegistry } from '../core/actions'
import { groupSpec, groupOf } from '../core/permissions'
import { slotCommands } from '../core/slots'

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

  /* 插件贡献的命令。
   *
   * 借鉴 Pulse 的「命令」扩展点：插件不只能往界面塞控件，还能注册一条命令，
   * 让它出现在命令面板里 —— 用户能搜到、能执行，插件才真正「用得上」。
   * 和内置动作合并显示，插件命令排在后面，不抢内置的位次。 */
  const pluginCommands = slotCommands('palette.commands').filter((command) => {
    const needle = query.trim().toLowerCase()
    if (!needle) return true
    return (
      command.title.toLowerCase().includes(needle) ||
      (command.keywords ?? []).some((keyword) => keyword.toLowerCase().includes(needle))
    )
  })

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
          {pluginCommands.map((command, i) => {
            const position = results.length + i
            return (
              <button
                key={command.id}
                className={`palette__row${position === index ? ' palette__row--active' : ''}`}
                onMouseEnter={() => setIndex(position)}
                onClick={() => {
                  store.setCommandPalette(false)
                  try {
                    // 命令的 run 只接收受控上下文；宿主负责取当前目录并显示结果。
                    const message = command.run({ folder: undefined })
                    if (typeof message === 'string' && message) store.showToast(message)
                  } catch (error) {
                    // 插件命令是第三方代码，抛错不能把整个命令面板带崩。
                    console.error('[palette] 插件命令执行失败', command.id, error)
                    store.showToast('插件命令执行失败', 'warn')
                  }
                }}
              >
                <span className="palette__title">{command.title}</span>
                <span className="palette__group">插件</span>
                <span className="palette__id">{command.id}</span>
              </button>
            )
          })}
          {results.length === 0 && pluginCommands.length === 0 && (
            <div className="palette__row" style={{ color: 'var(--wg-text-faint)' }}>
              没有匹配的命令
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
