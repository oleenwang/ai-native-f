import { store, useStoreSnapshot } from '../state/store'
import { useGitStatus } from '../core/fs-bridge'
import ToolbarStrip from './ToolbarStrip'
import { CommandIcon, GitBranchIcon, MoonIcon, PlusIcon, SunIcon, XIcon } from './icons'

/**
 * Title bar with workspace tabs.
 *
 * Each tab owns a complete pane layout, so switching tabs restores that tab's
 * panes, split ratios and focus rather than reusing one global grid.
 *
 * 顶栏也显示当前窗格的 Git 分支（P2-3）。为什么放这里而不是每个窗格自己的工具条：
 * 分支是"这个目录属于哪个仓库"的属性，用户扫一眼顶栏就该知道；而"不是 Git 仓库"
 * 这件事必须说出口 —— 空着不显示会让用户以为"很干净"。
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

  /* 只看活动窗格的目录：多窗格时顶栏回答的是"你正在看的那个"。
   * fsRevision 变了就重查（文件操作之后分支/改动数可能立刻不同）。 */
  const activePane = state.panes.find((pane) => pane.id === state.activePaneId)
  const folder = activePane?.files?.path ?? ''
  const git = useGitStatus(folder, state.fsRevision)

  const gitState = !folder || !git ? 'loading' : git.gitAvailable === false ? 'no-git' : !git.isRepo ? 'not-a-repo' : 'repo'
  const changes = git?.counts?.total ?? 0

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
                  <XIcon size={12} />
                </button>
              )}
            </div>
          )
        })}
        <button className="iconbtn" title="新建标签页 (Ctrl+T)" aria-label="新建标签页" onClick={() => store.newTab()}>
          <PlusIcon />
        </button>
      </div>

      {/* Git 分支 / 非仓库说明。四态各自有自己的文案，不用"没有改动"糊过去。 */}
      {folder && (
        <div
          className="titlebar__git"
          data-testid="titlebar-git"
          data-git-state={gitState}
          title={git?.message ?? (gitState === 'loading' ? '正在读取 Git 状态…' : '')}
        >
          {/* 只在"确实是 Git 仓库"时占顶栏。
           *
           * 之前这里会显示「无 Git（找不到 git 命令）」和「不是 Git 仓库」——
           * 前者对用户是噪音（他没装 git 也不是做错了什么，而且改不了），
           * 后者几乎每个普通文件夹都会出现，等于顶栏常驻一条红字。
           *
           * Git 是**可选增强**，不是必备功能：它不可用时应该安静地不出现，
           * 而不是在顶栏报警。装没装 git 这件事放在 设置 → 关于 里说明。
           *
           * 注意区分两种"不知道"：
           *   - 没装 git / 不是仓库 → 这是"功能不适用"，不显示（本分支）
           *   - 是仓库但读不到状态 → 那是真的异常，仍要显示（见 git.message 的 title） */}
          {gitState === 'loading' && null}
          {gitState === 'repo' && (
            <>
              <GitBranchIcon size={13} />
              <span className="titlebar__git-branch" data-testid="titlebar-branch">
                {git?.branch ?? 'HEAD'}
              </span>
              {git?.detached && <span className="titlebar__git-warn">（detached）</span>}
              {changes > 0 ? (
                <span className="titlebar__git-count" data-testid="titlebar-git-count">
                  {changes} 项改动
                </span>
              ) : (
                <span className="titlebar__git-clean" data-testid="titlebar-git-count">
                  干净
                </span>
              )}
            </>
          )}
        </div>
      )}

      <ToolbarStrip />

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
        aria-label="命令面板"
        onClick={() => store.setCommandPalette(true)}
      >
        <CommandIcon />
      </button>
      <button
        className="iconbtn"
        title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
        aria-label={theme === 'dark' ? '切换到浅色' : '切换到深色'}
        onClick={onToggleTheme}
      >
        {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
      </button>
    </header>
  )
}
