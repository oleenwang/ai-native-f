import { useMemo } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { listDirectory, statFile } from '../mock/fs'
import { basename } from '../core/location'
import FilePreview from './FilePreview'

function formatSize(bytes?: number): string {
  if (bytes === undefined) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(ms?: number): string {
  if (!ms) return '—'
  const date = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export default function DetailBar() {
  const state = useStoreSnapshot()
  const pane = state.panes.find((p) => p.id === state.activePaneId)
  const selected = pane?.files?.selected ?? []

  const entry = useMemo(() => {
    if (!selected.length) return undefined
    return statFile(selected[selected.length - 1])
  }, [selected])

  if (!pane) return null

  if (pane.kind === 'web') {
    return (
      <aside className="detailbar">
        <div className="detailbar__section">
          <div className="detailbar__title">🌐 {pane.web?.title ?? '网页'}</div>
          <div className="detailbar__row">
            <span className="detailbar__key">地址</span>
            <span className="detailbar__val">{pane.web?.url}</span>
          </div>
        </div>
        <div className="detailbar__section">
          <div className="hint">
            网站是窗格的一种内容类型，与文件夹平级。
            <br />
            按 <b>Ctrl+Tab</b> 可在同一窗格内切回文件夹，两者各自保留滚动位置与历史。
          </div>
        </div>
      </aside>
    )
  }

  if (!entry) {
    return (
      <aside className="detailbar">
        <div className="detailbar__section">
          <div className="detailbar__title">📁 {basename(pane.files?.path ?? '')}</div>
          <div className="detailbar__row">
            <span className="detailbar__key">路径</span>
            <span className="detailbar__val">{pane.files?.path}</span>
          </div>
          <div className="detailbar__row">
            <span className="detailbar__key">条目</span>
            <span className="detailbar__val">{listDirectory(pane.files?.path ?? '').length} 项</span>
          </div>
        </div>
        <div className="detailbar__section">
          <div className="hint">
            选中文件查看属性与预览。
            <br />
            双击 <b>.url</b> 文件会在当前窗格就地打开网站。
            <br />
            按住悬停可快速预览。
          </div>
        </div>
      </aside>
    )
  }

  const isDir = entry.type === 'directory'

  return (
    <aside className="detailbar">
      <div className="detailbar__section">
        <div className="detailbar__title">{entry.name}</div>
        <div className="detailbar__row">
          <span className="detailbar__key">类型</span>
          <span className="detailbar__val">
            {isDir ? '文件夹' : entry.url ? '网址快捷方式' : '文件'}
          </span>
        </div>
        <div className="detailbar__row">
          <span className="detailbar__key">大小</span>
          <span className="detailbar__val">{formatSize(entry.size)}</span>
        </div>
        <div className="detailbar__row">
          <span className="detailbar__key">修改时间</span>
          <span className="detailbar__val">{formatTime(entry.modified)}</span>
        </div>
      </div>

      {!isDir && (
        <div className="detailbar__section" style={{ padding: '8px 0 0' }}>
          <div className="detailbar__key" style={{ padding: '0 12px 4px' }}>
            预览
          </div>
          <div className="preview preview--detail">
            <FilePreview
              name={entry.name}
              onOpenWeb={(url) => store.openWeb(url)}
            />
          </div>
        </div>
      )}

      {isDir && (
        <div className="detailbar__section">
          <div className="detailbar__key" style={{ marginBottom: 4 }}>
            内容（{listDirectory(entry.path).length} 项）
          </div>
          {listDirectory(entry.path)
            .slice(0, 8)
            .map((child) => (
              <div key={child.path} className="detailbar__row">
                <span className="detailbar__key">{child.type === 'directory' ? '📁' : '📄'}</span>
                <span className="detailbar__val">{child.name}</span>
              </div>
            ))}
        </div>
      )}
    </aside>
  )
}
