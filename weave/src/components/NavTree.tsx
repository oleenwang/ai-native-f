import { useEffect, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { joinPath } from '../core/location'
import { moveEntry, MOCK_ROOT } from '../mock/fs'
import { browseRoots, isElectron } from '../core/fs-bridge'
import { DRAG_MIME } from './Pane'

/**
 * Navigation tree: quick access (folders and sites mixed), drives, workspaces.
 *
 * Folders also accept drops, so a file can be moved without opening the
 * destination first. In Electron the drive list comes from the real machine;
 * in a browser it falls back to the mock tree.
 */
export default function NavTree() {
  const state = useStoreSnapshot()
  const active = state.panes.find((p) => p.id === state.activePaneId)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [roots, setRoots] = useState<{ label: string; path: string }[]>([])

  useEffect(() => {
    void browseRoots().then(setRoots)
  }, [])

  const isActive = (kind: 'file' | 'web', value: string) =>
    active?.location.kind === kind &&
    (kind === 'file' ? active.location.path === value : active.location.url === value)

  const folderDropProps = (path: string) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!event.dataTransfer.types.includes(DRAG_MIME)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      setDropTarget(path)
    },
    onDragLeave: () => setDropTarget((current) => (current === path ? null : current)),
    onDrop: (event: React.DragEvent) => {
      event.preventDefault()
      setDropTarget(null)
      const source = event.dataTransfer.getData(DRAG_MIME)
      if (!source) return
      if (source === path) return
      if (moveEntry(source, path)) {
        store.showToast(`已移动到 ${path.split(/[\\/]/).pop()}`)
        store.refresh()
      } else {
        store.showToast('无法移动到那里', 'warn')
      }
    },
  })

  const folderButton = (key: string, label: string, path: string, icon: string, indent = 0) => (
    <button
      key={key}
      className={`navtree__item${isActive('file', path) ? ' navtree__item--active' : ''}${
        dropTarget === path ? ' navtree__item--drop' : ''
      }`}
      style={indent ? { paddingLeft: 18 + indent } : undefined}
      onClick={() => store.openPath(path)}
      title={path}
      {...folderDropProps(path)}
    >
      <span className="navtree__icon">{icon}</span>
      <span className="navtree__label">{label}</span>
    </button>
  )

  return (
    <nav className="navtree">
      <div className="navtree__section">
        <div className="navtree__heading">快速访问</div>
        {state.bookmarks.map((bookmark) =>
          bookmark.location.kind === 'web' ? (
            <button
              key={bookmark.id}
              className={`navtree__item${
                isActive('web', bookmark.location.url) ? ' navtree__item--active' : ''
              }`}
              onClick={() => store.openWeb(bookmark.location.url)}
              title={bookmark.location.url}
            >
              <span className="navtree__icon">🌐</span>
              <span className="navtree__label">{bookmark.label}</span>
            </button>
          ) : (
            folderButton(bookmark.id, bookmark.label, bookmark.location.path, '📁')
          ),
        )}
      </div>

      <div className="navtree__section">
        <div className="navtree__heading">此电脑</div>
        {roots.length > 0
          ? roots.map((root) => folderButton(`root-${root.path}`, root.label, root.path, '💾'))
          : folderButton('drive-c', '本地磁盘 (C:)', 'C:\\', '💾')}
        {!isElectron() && (
          <>
            {folderButton('f-素材', '素材', joinPath(MOCK_ROOT, '素材'), '📁')}
            {folderButton('f-项目A', '项目A', joinPath(MOCK_ROOT, '项目A'), '📁')}
            {folderButton('f-交付', '交付', joinPath(MOCK_ROOT, '交付'), '📁')}
          </>
        )}
      </div>

      <div className="navtree__section">
        <div className="navtree__heading">工作区</div>
        {state.workspaces.map((workspace) => (
          <div key={workspace.id}>
            <button
              className="navtree__item"
              onClick={() => {
                const first = workspace.roots[0]
                if (first.kind === 'web') store.openWeb(first.url)
                else store.openPath(first.path)
              }}
            >
              <span className="navtree__icon" style={{ color: workspace.color }}>
                ◈
              </span>
              <span className="navtree__label">{workspace.name}</span>
            </button>
            {workspace.roots.map((root, index) =>
              root.kind === 'web' ? (
                <button
                  key={`${workspace.id}-${index}`}
                  className="navtree__item"
                  style={{ paddingLeft: 30 }}
                  onClick={() => store.openWeb(root.url)}
                >
                  <span className="navtree__icon">🌐</span>
                  <span className="navtree__label">{root.url}</span>
                </button>
              ) : (
                folderButton(
                  `${workspace.id}-${index}`,
                  root.path.split(/[\\/]/).pop() ?? root.path,
                  root.path,
                  '·',
                  12,
                )
              ),
            )}
          </div>
        ))}
      </div>
    </nav>
  )
}
