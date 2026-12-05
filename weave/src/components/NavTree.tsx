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
    if (moveEntry(source, target)) {
      store.showToast(`已移动到 ${target.split(/[\\/]/).pop()}`)
      store.refresh()
    } else {
      store.showToast('无法移动到那里', 'warn')
    }
  }

  const groups = useMemo<SidebarGroup[]>(() => {
    const list: SidebarGroup[] = []

    // 收藏：书签，文件和网站混排
    if (state.bookmarks.length > 0) {
      list.push({
        id: 'bookmarks',
        title: '收藏',
        count: state.bookmarks.length,
        items: state.bookmarks.map((bookmark) =>
          bookmark.location.kind === 'web'
            ? {
                id: bookmark.id,
                label: bookmark.label,
                icon: sidebarIcons.globe,
                active: isActiveWeb(bookmark.location.url),
                title: bookmark.location.url,
                onClick: () => store.openWeb(bookmark.location.url),
              }
            : {
                id: bookmark.id,
                label: bookmark.label,
                icon: sidebarIcons.folder,
                dropPath: bookmark.location.path,
                active: isActiveFile(bookmark.location.path),
                title: bookmark.location.path,
                onClick: () => store.openPath(bookmark.location.path),
              },
        ),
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

    // 工作区
    if (state.workspaces.length > 0) {
      list.push({
        id: 'workspaces',
        title: '工作区',
        count: state.workspaces.length,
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

    // 标签：用户定义的标签，计数来自文件映射；点击按标签过滤当前窗格
    if (state.tags.length > 0) {
      list.push({
        id: 'tags',
        title: '标签',
        count: state.tags.length,
        onAdd: () => {
          const typed = window.prompt('新标签名称', '')
          const name = typed?.trim()
          if (!name) return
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
          if (moveEntries([source], target)) {
            store.showToast(`已移动到 ${target.split(/[\\/]/).pop()}`)
            store.refresh()
          } else {
            store.showToast('无法移动到那里', 'warn')
          }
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

