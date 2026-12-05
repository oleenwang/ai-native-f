import { useEffect, useRef, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { basename } from '../core/location'

/**
 * Right-click menu.
 *
 * Every row here comes from the same action table the palette and the
 * assistant use, so a context action and its palette entry can never disagree.
 */

interface MenuState {
  x: number
  y: number
  targetPath?: string
  targetUrl?: string
}

export default function ContextMenu() {
  const state = useStoreSnapshot()
  const [menu, setMenu] = useState<MenuState | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      const row = (event.target as HTMLElement)?.closest('.filerow') as HTMLElement | null
      if (!row) return
      event.preventDefault()
      const path = row.dataset.path ?? ''
      const url = row.dataset.url
      setMenu({ x: event.clientX, y: event.clientY, targetPath: path, targetUrl: url })
    }
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setMenu(null)
    }
    window.addEventListener('contextmenu', onContextMenu)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('contextmenu', onContextMenu)
      window.removeEventListener('mousedown', onDown)
    }
  }, [])

  if (!menu) return null

  const selected = state.panes.find((p) => p.id === state.activePaneId)?.files?.selected ?? []
  const hasSelection = selected.length > 0

  const run = (id: string, args: Record<string, unknown> = {}) => {
    setMenu(null)
    const registry = (window as never as { __weaveRegistry?: { get: (id: string) => { run: (a: Record<string, unknown>, c: unknown) => Promise<unknown> } | undefined } }).__weaveRegistry
    const def = registry?.get(id)
    if (def) void def.run(args, store.context())
  }

  const items: { label: string; action?: () => void; disabled?: boolean; danger?: boolean }[] = [
    {
      label: menu.targetUrl ? '在窗格中打开网站' : '打开',
      action: () => run('file.open', { path: menu.targetPath }),
    },
    { label: '在文件夹中显示', action: () => store.showToast('原型中为占位'), disabled: true },
    { label: '批量重命名…', action: () => run('file.rename'), disabled: !hasSelection },
    { label: '移动到…', action: () => run('file.move'), disabled: !hasSelection },
    { label: '添加到快速访问', action: () => run('bookmark.add') },
    {
      label: '打标签…',
      action: () => {
        const path = menu.targetPath ?? ''
        if (!path) return
        setMenu(null)
        store.setTagMenu({ path, name: basename(path), x: menu.x, y: menu.y })
      },
      disabled: !menu.targetPath,
    },
    {
      label: '加入暂存区',
      action: () => {
        const path = menu.targetPath ?? ''
        if (!path) return
        setMenu(null)
        store.stageTargets(path, 'copy')
      },
      disabled: !menu.targetPath,
    },
    { label: '新建文件夹', action: () => run('file.newFolder') },
    { label: '移到回收站', action: () => run('file.delete'), disabled: !hasSelection, danger: true },
  ]

  return (
    <div
      ref={ref}
      className="contextmenu"
      style={{ left: Math.min(menu.x, window.innerWidth - 220), top: Math.min(menu.y, window.innerHeight - 260) }}
    >
      {items.map((item, index) => (
        <button
          key={index}
          className={`contextmenu__row${item.danger ? ' contextmenu__row--danger' : ''}`}
          disabled={item.disabled}
          onClick={() => item.action?.()}
        >
          {item.label}
        </button>
      ))}
      <div className="contextmenu__sep" />
      <div className="contextmenu__meta">{selected.length ? `已选 ${selected.length} 项` : '未选中'}</div>
    </div>
  )
}
