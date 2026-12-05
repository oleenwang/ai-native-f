import { useEffect, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { isElectron, listDirectory } from '../core/fs-bridge'

export default function StatusBar() {
  const state = useStoreSnapshot()
  const pane = state.panes.find((p) => p.id === state.activePaneId)
  const selected = pane?.files?.selected ?? []
  const directory = pane?.files?.path ?? ''

  const [itemCount, setItemCount] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    if (pane?.kind !== 'files' || !directory) {
      setItemCount(null)
      return
    }
    void listDirectory(directory).then((result) => {
      if (!cancelled) setItemCount(result.entries.length)
    })
    return () => {
      cancelled = true
    }
  }, [pane?.kind, directory, state.fsRevision])

  const left =
    pane?.kind === 'web'
      ? '🌐 网页'
      : `${itemCount ?? '—'} 项${selected.length ? ` · 已选 ${selected.length}` : ''}`

  return (
    <footer className="statusbar">
      <span>{left}</span>
      <span className="statusbar__spacer" />
      <span>{isElectron() ? '文件系统：真实磁盘' : '文件系统：原型数据'}</span>
      <span>DSH {state.assistantConnected ? '已连接' : '未连接'}</span>
      <button className="iconbtn" title="显示/隐藏助手 (Ctrl+J)" onClick={() => store.toggleAssistant()}>
        {state.assistantOpen ? '▾' : '▸'}
      </button>
    </footer>
  )
}
