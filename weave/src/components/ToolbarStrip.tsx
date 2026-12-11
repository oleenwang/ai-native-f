import { useStoreSnapshot } from '../state/store'
import { SEPARATOR } from '../state/toolbar'
import {
  ActivityIcon,
  CommandIcon,
  ExternalIcon,
  PanelIcon,
  PlusIcon,
  RefreshIcon,
  RenameIcon,
  SplitIcon,
  TrashIcon,
  UndoIcon,
  ViewCompareIcon,
} from './icons'
import type { ReactNode } from 'react'

/**
 * 动作 id → 图标。
 *
 * 为什么要这张表：默认工具栏原来是六个**文字按钮**连成一排
 * （"新建文件夹 批量重命名 移到回收站 撤销 显示/隐藏助手面板 打开活动面板"），
 * 在 1440px 宽下占了顶栏一半，看起来像一排菜单项而不是工具栏。
 *
 * Windows 11 的工具栏是图标 + 悬停提示：省空间、扫视快。
 * 固定的是动作 id，所以这张表按 id 查；查不到的退回文字
 * （插件贡献的动作没有图标，硬编一个反而容易错）。
 */
const ACTION_ICONS: Record<string, ReactNode> = {
  'file.newFolder': <PlusIcon />,
  'file.rename': <RenameIcon />,
  'file.delete': <TrashIcon />,
  'file.alias': <RenameIcon />,
  'file.openWeb': <ExternalIcon />,
  'edit.undo': <UndoIcon />,
  'assistant.toggle': <PanelIcon />,
  'assistant.dock': <PanelIcon />,
  'app.activity': <ActivityIcon />,
  'app.settings': <CommandIcon />,
  'pane.split': <SplitIcon />,
  'pane.compare': <ViewCompareIcon />,
  'web.reload': <RefreshIcon />,
  'file.open': <ExternalIcon />,
}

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
        const icon = ACTION_ICONS[item.id]
        return (
          <button
            key={item.id}
            type="button"
            className={`toolbarstrip__btn${icon ? ' toolbarstrip__btn--icon' : ''}`}
            data-toolbar-action={item.id}
            title={title}
            aria-label={title}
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
            {icon ?? title}
          </button>
        )
      })}
    </div>
  )
}
