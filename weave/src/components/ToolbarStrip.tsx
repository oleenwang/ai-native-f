import { useStoreSnapshot } from '../state/store'
import { SEPARATOR } from '../state/toolbar'

/**
 * 顶栏固定命令区。
 *
 * 用户可以固定常用命令、调整顺序、加入分隔线（Pulse 的"工具栏按习惯摆放"）。
 *
 * 固定的是**动作 id**，跑的是同一张动作表 —— 所以这里的按钮和菜单里的
 * 同一个命令表现完全一致（包括权限确认和撤销记录）。
 */
export default function ToolbarStrip() {
  const state = useStoreSnapshot()

  /* 直接读 registry，不缓存。
   *
   * registry 是在 App 挂载后的 useEffect 里注册的，比子组件首渲染晚一拍。
   * 用 useMemo 缓存的话，第一次渲染时 registry 还是 undefined，之后没有新
   * state 触发重算 —— 按钮就永远不显示了。 */
  const defs = new Map(
    ((window as never as { __weaveRegistry?: { list: () => Array<{ id: string; title: string }> } }).__weaveRegistry?.list() ?? []).map(
      (def) => [def.id, def.title],
    ),
  )

  const items = state.toolbar.items
  if (!items.length) return null

  return (
    <div className="toolbarstrip" data-testid="toolbar-strip">
      {items.map((item, index) => {
        if (item.id === SEPARATOR) {
          return <span key={`sep-${index}`} className="toolbarstrip__sep" aria-hidden="true" />
        }
        const title = defs.get(item.id)
        // 动作没了（契约改了 / 插件卸了）就不显示 —— 留一个点不动的死按钮更糟
        if (!title) return null
        return (
          <button
            key={item.id}
            type="button"
            className="toolbarstrip__btn"
            data-toolbar-action={item.id}
            title={title}
            onClick={() => {
              /* 走和 MCP、快捷键同一条路径（window.__weaveRunAction → applyAction），
               * 所以固定下来的按钮和菜单里的同一个命令表现完全一致：
               * 权限确认、撤销记录、参数处理，全都一样。 */
              const runner = (window as never as {
                __weaveRunAction?: (action: string, args: Record<string, unknown>) => Promise<unknown>
              }).__weaveRunAction
              void runner?.(item.id, {})
            }}
          >
            {title}
          </button>
        )
      })}
    </div>
  )
}
