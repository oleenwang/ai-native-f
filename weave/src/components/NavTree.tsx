import { useEffect, useMemo, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { joinPath } from '../core/location'
import { MOCK_ROOT } from '../mock/fs'
import { moveEntries } from '../core/fs-bridge'
import { browseRoots, isElectron } from '../core/fs-bridge'
import Sidebar, { sidebarIcons, type SidebarGroup, type SidebarState } from './Sidebar'
import TagPicker from './TagPicker'
import StagingPanel from './StagingPanel'

/**
 * A tag glyph coloured by the tag itself.
 *
 * `sidebarIcons` holds shared constants, so it cannot express a per-label
 * colour; drawing the glyph here keeps the stroke language and lets the colour
 * be data.
 */
function TagIcon({ color }: { color: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke={color}
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2.5 8.5V3h5.5l5 5-5.5 5.5z" />
      <circle cx="5.5" cy="6" r="1" fill={color} stroke="none" />
    </svg>
  )
}

/**
 * Navigation sidebar.
 *
 * This file owns the DATA (bookmarks, drives, workspaces, plugin groups) and the
 * drop behaviour; `Sidebar` owns the appearance and its three shapes
 * (expanded / rail / hidden). Keeping the split means the sidebar can be
 * restyled without touching store plumbing, and the data can grow without
 * knowing anything about CSS.
 */
export default function NavTree() {
  const state = useStoreSnapshot()
  const active = state.panes.find((p) => p.id === state.activePaneId)
  const [roots, setRoots] = useState<{ label: string; path: string }[]>([])
  const [sidebarState, setSidebarState] = useState<SidebarState>('expanded')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})

  useEffect(() => {
    void browseRoots().then(setRoots)
  }, [])

  const isActiveFile = (path: string) => active?.location.kind === 'file' && active.location.path === path
  const isActiveWeb = (url: string) => active?.location.kind === 'web' && active.location.url === url

  /** Move a dragged file onto a folder in the sidebar. */
  const handleDrop = (source: string, target: string) => {
    if (!source || source === target) return
    /* 用真实的 moveEntries（异步），不是 mock/fs 里那个同步的 moveEntry。
     *
     * 之前这里调的是 moveEntry —— 它没被 import（ReferenceError），
     * 而且是给浏览器原型用的空壳，在 Electron 里搬不动文件。
     * tsc --noEmit 第一次把这个抓出来。 */
    void moveEntries([source], target).then((result) => {
      if (result.ok) {
        store.showToast(`已移动到 ${target.split(/[\\/]/).pop()}`)
        store.refresh()
      } else {
        store.showToast(result.error ?? '无法移动到那里', 'warn')
      }
    })
  }

  const groups = useMemo<SidebarGroup[]>(() => {
    const list: SidebarGroup[] = []

    // 收藏：书签，文件和网站混排。
    // 分组**常驻**：只在非空时渲染的话，新装的应用里根本没有「收藏」，
    // 用户也就无从发现"可以收藏"。
    {
      list.push({
        id: 'bookmarks',
        title: '收藏',
        count: state.bookmarks.length,
        addPlaceholder: '给当前位置起个名字',
        onAdd: (label: string) => {
          const active = store.activePane()
          const location = active?.location
          if (!location) return
          store.addBookmark(label, location)
          store.showToast(`已收藏「${label}」`)
        },
        items: state.bookmarks.map((bookmark) => {
          /* 先把 location 收窄成一个变量，三元里才能用 —— 直接在三元里
           * 写 bookmark.location.url，TS 不知道这是 WebLocation。 */
          const location = bookmark.location
          return location.kind === 'web'
            ? {
                id: bookmark.id,
                label: bookmark.label,
                icon: sidebarIcons.globe,
                active: isActiveWeb(location.url),
                title: location.url,
                onClick: () => store.openWeb(location.url),
              }
            : {
                id: bookmark.id,
                label: bookmark.label,
                icon: sidebarIcons.folder,
                dropPath: location.path,
                active: isActiveFile(location.path),
                title: location.path,
                onClick: () => store.openPath(location.path),
              }
        }),
      })
    }

    // 此电脑：真实盘符，浏览器里退回 mock 目录
    const driveItems = roots.length
      ? roots.map((root) => ({
          id: `root-${root.path}`,
          label: root.label,
          icon: sidebarIcons.disk,
          dropPath: root.path,
          active: isActiveFile(root.path),
          title: root.path,
          onClick: () => store.openPath(root.path),
        }))
      : [
          {
            id: 'mock-素材',
            label: '素材',
            icon: sidebarIcons.folder,
            dropPath: joinPath(MOCK_ROOT, '素材'),
            onClick: () => store.openPath(joinPath(MOCK_ROOT, '素材')),
          },
          {
            id: 'mock-项目A',
            label: '项目A',
            icon: sidebarIcons.folder,
            dropPath: joinPath(MOCK_ROOT, '项目A'),
            onClick: () => store.openPath(joinPath(MOCK_ROOT, '项目A')),
          },
          {
            id: 'mock-交付',
            label: '交付',
            icon: sidebarIcons.folder,
            dropPath: joinPath(MOCK_ROOT, '交付'),
            onClick: () => store.openPath(joinPath(MOCK_ROOT, '交付')),
          },
        ]

    list.push({ id: 'drives', title: '此电脑', items: driveItems })

    // 工作区：常驻。root 取当前所有窗格的位置 —— 工作区的意思是"这几处一起干活"，
    // 建的时候直接抓当前布局，比让用户再逐个挑一遍更接近真实意图。
    {
      list.push({
        id: 'workspaces',
        title: '工作区',
        count: state.workspaces.length,
        addPlaceholder: '工作区名称（用当前窗格）',
        onAdd: (name: string) => {
          const workspace = store.createWorkspace(name)
          store.showToast(`已建工作区「${workspace.name}」，含 ${workspace.roots.length} 个位置`)
        },
        items: state.workspaces.map((workspace) => ({
          id: workspace.id,
          label: workspace.name,
          icon: sidebarIcons.workspace,
          title: workspace.roots.map((r) => (r.kind === 'web' ? r.url : r.path)).join('\n'),
          onClick: () => {
            const first = workspace.roots[0]
            if (!first) return
            if (first.kind === 'web') store.openWeb(first.url)
            else store.openPath(first.path)
          },
        })),
      })
    }

    // 标签：常驻。原来用 window.prompt 取名 —— Electron 里没有 prompt，
    // 点了 + 毫无反应，用户以为功能不存在。现在由侧栏的内联输入框接管。
    {
      list.push({
        id: 'tags',
        title: '标签',
        count: state.tags.length,
        addPlaceholder: '新标签名称',
        onAdd: (name: string) => {
          store.addTag(name)
          store.showToast(`已新建标签「${name}」`)
        },
        items: state.tags.map((tag) => ({
          id: tag.id,
          label: tag.name,
          icon: <TagIcon color={tag.color} />,
          count: store.tagCount(tag.id),
          title: `${tag.name} · 点击按标签过滤`,
          onClick: () => void store.openTagFilter(tag.id),
        })),
      })
    }

    return list
  }, [state.bookmarks, state.workspaces, state.tags, state.tagAssignments, roots, active])

  /* Plugin-contributed sidebar groups.
   *
   * The host exposes them through the plugin bridge; until that IPC lands the
   * list stays empty, which is why the prop is wired now rather than later —
   * the shape is the contract, not the data. */
  const pluginGroups = useMemo<SidebarGroup[]>(() => [], [])

  return (
    <>
      <Sidebar
        state={sidebarState}
        groups={groups}
        pluginGroups={pluginGroups}
        collapsed={collapsed}
        onToggleGroup={(id) => setCollapsed((current) => ({ ...current, [id]: !current[id] }))}
        onCycleState={() =>
          setSidebarState((current) =>
            current === 'expanded' ? 'rail' : current === 'rail' ? 'hidden' : 'expanded',
          )
        }
        onSearch={() => store.setCommandPalette(true)}
        onItemDrop={(item, payload) => {
          // The item carries its own path, so a drop moves the file instead of
          // just toasting.
          const target = item.dropPath
          const source = payload[0]
          if (!target || !source || source === target) return
          /* moveEntries 是异步的 —— 之前写成 `if (moveEntries(...))`，
           * Promise 恒为真，于是不管成功失败都提示"已移动"。
           * tsc --noEmit 抓出来的（TS2801）。 */
          void moveEntries([source], target).then((result) => {
            if (result.ok) {
              store.showToast(`已移动到 ${target.split(/[\\/]/).pop()}`)
              store.refresh()
            } else {
              store.showToast(result.error ?? '无法移动到那里', 'warn')
            }
          })
        }}
        onStagingDrop={(paths, op) => {
          const added = store.stagePaths(paths, op)
          if (added) store.showToast(`已加入暂存区 ${added} 项（${op === 'move' ? '移动' : '复制'}）`)
        }}
        stagingCount={state.staging.length}
        stagingOpen={state.stagingOpen}
        onStagingClick={() => store.setStagingOpen(!state.stagingOpen)}
      />

      {/* Overlays owned by the sidebar's data: a tag picker opened from a file
          row, and the staging panel behind the sidebar's count. Both are
          position: fixed, so they do not take a slot in the flex row. */}
      <TagPicker />
      <StagingPanel />
    </>
  )
}

