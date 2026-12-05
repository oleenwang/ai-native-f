import { useEffect, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { basename } from '../core/location'
import { listDirectory, statEntry } from '../core/fs-bridge'
import FilePreview from './FilePreview'
import type { FileEntry } from '../core/types'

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
  const directory = pane?.files?.path ?? ''

  const [entry, setEntry] = useState<FileEntry | undefined>(undefined)
  const [childCount, setChildCount] = useState<number | null>(null)
  const [children, setChildren] = useState<FileEntry[]>([])

  // Resolve the selected entry and the current directory's size asynchronously,
  // because in Electron they come from real disk over IPC.
  useEffect(() => {
    let cancelled = false
    if (!selected.length) {
      setEntry(undefined)
      return
    }
    void statEntry(selected[selected.length - 1]).then((found) => {
      if (!cancelled) setEntry(found)
    })
    return () => {
      cancelled = true
    }
  }, [selected.join('\u0000')])

  useEffect(() => {
    let cancelled = false
    if (!directory) return
    void listDirectory(directory).then((result) => {
      if (!cancelled) setChildCount(result.entries.length)
    })
    return () => {
      cancelled = true
    }
  }, [directory, state.fsRevision])

  // When a folder is selected, preview its direct children.
  const entryPath = entry?.path
  const entryIsDir = entry?.type === 'directory'
  useEffect(() => {
    let cancelled = false
    if (!entryPath || !entryIsDir) {
      setChildren([])
      return
    }
    void listDirectory(entryPath).then((result) => {
      if (!cancelled) setChildren(result.entries)
    })
    return () => {
      cancelled = true
    }
  }, [entryPath, entryIsDir, state.fsRevision])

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
            <span className="detailbar__val">{childCount ?? '—'} 项</span>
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
              path={entry.path}
              onOpenWeb={(url) => store.openWeb(url)}
            />
          </div>
        </div>
      )}

      {isDir && (
        <div className="detailbar__section">
          <div className="detailbar__key" style={{ marginBottom: 4 }}>
            内容（{children.length} 项）
          </div>
          {children.slice(0, 8).map((child) => (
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
