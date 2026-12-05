import { store, useStoreSnapshot } from '../state/store'
import { listDirectory } from '../mock/fs'

export default function StatusBar() {
  const state = useStoreSnapshot()
  const pane = state.panes.find((p) => p.id === state.activePaneId)
  const selected = pane?.files?.selected ?? []
  const count = pane?.kind === 'files' ? listDirectory(pane.files?.path ?? '').length : 0

  return (
    <footer className="statusbar">
      <span>
        {pane?.kind === 'web' ? '🌐 网页' : `${count} 项`}
        {selected.length > 0 && ` · 已选 ${selected.length}`}
      </span>
      <span className="statusbar__spacer" />
      <span>DSH 已连接 · mock provider</span>
      <button
        className="iconbtn"
        title="显示/隐藏助手 (Ctrl+J)"
        onClick={() => store.toggleAssistant()}
      >
        {state.assistantOpen ? '▾' : '▸'}
      </button>
    </footer>
  )
}
