import { store, useStoreSnapshot } from '../state/store'

/**
 * Title bar with workspace tabs.
 *
 * Each tab owns a complete pane layout, so switching tabs restores that tab's
 * panes, split ratios and focus rather than reusing one global grid.
 */
export default function TitleBar({
  theme,
  onToggleTheme,
}: {
  theme: 'dark' | 'light'
  onToggleTheme: () => void
}) {
  const state = useStoreSnapshot()
  const workspace = state.workspaces.find((w) => w.id === state.activeWorkspaceId)

  return (
    <header className="titlebar">
      <div className="titlebar__tabs">
        {state.tabs.map((tab) => {
          const active = tab.id === state.activeTabId
          return (
            <div
              key={tab.id}
              className={`titlebar__tab${active ? ' titlebar__tab--active' : ''}`}
              onClick={() => store.selectTab(tab.id)}
              title={store.tabTitle(tab)}
            >
              <span>{store.tabIcon(tab)}</span>
              <span className="titlebar__tablabel">{store.tabTitle(tab)}</span>
              {state.tabs.length > 1 && (
                <button
                  className="titlebar__tabclose"
                  aria-label="关闭标签页"
                  onClick={(event) => {
                    event.stopPropagation()
                    store.closeTab(tab.id)
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          )
        })}
        <button className="iconbtn" title="新建标签页 (Ctrl+T)" onClick={() => store.newTab()}>
          +
        </button>
      </div>

      <div className="titlebar__spacer" />

      <div className="titlebar__workspace">
        {workspace && (
          <>
            <span className="workspace-dot" style={{ background: workspace.color }} />
            <span>{workspace.name}</span>
          </>
        )}
      </div>

      <button
        className="iconbtn"
        title="命令面板 (Ctrl+Shift+K)"
        onClick={() => store.setCommandPalette(true)}
      >
        ⌘
      </button>
      <button
        className="iconbtn"
        title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
        onClick={onToggleTheme}
      >
        {theme === 'dark' ? '☀' : '☾'}
      </button>
    </header>
  )
}
