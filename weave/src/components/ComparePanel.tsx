import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  compareDirectories,
  type CompareDirsResult,
  type CompareEntry,
  type CompareStatus,
} from '../core/fs-bridge'
import TextDiff from './TextDiff'
import { XIcon } from './icons'

/**
 * 目录对比面板。
 *
 * 为什么不放进 store：对比是"一次动作打开的一块浮层"，不是可持久化的布局状态；
 * task-33 又明确不改 store.ts。所以这里用一个模块级的极小订阅源（openCompare /
 * useCompareRequest）把动作和组件接起来，App 只负责渲染 <ComparePanel />。
 *
 * 结果默认只看差异：两棵目录树里相同的条目通常占绝大多数，全部列出来等于没信息。
 * 行数按 MAX_ROWS 截断，5000 条 DOM 行会让打开面板的那一下卡住几百毫秒。
 */

export interface CompareRequest {
  left: string
  right: string
}

/* ---- 动作 → 面板的极小订阅源 ------------------------------------------- */

let activeRequest: CompareRequest | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/** 从动作层打开对比面板。重复调用以最后一次为准。 */
export function openCompare(request: CompareRequest): void {
  activeRequest = { left: String(request.left ?? ''), right: String(request.right ?? '') }
  emit()
}

/** 关闭对比面板。 */
export function closeCompare(): void {
  activeRequest = null
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getActiveRequest(): CompareRequest | null {
  return activeRequest
}

/** 当前请求；面板关闭时为 null。 */
export function useCompareRequest(): CompareRequest | null {
  return useSyncExternalStore(subscribe, getActiveRequest, getActiveRequest)
}

/* ---- 展示元数据 -------------------------------------------------------- */

const STATUS_META: Record<CompareStatus, { label: string; color: string }> = {
  same: { label: '相同', color: 'var(--wg-text-muted)' },
  'left-only': { label: '仅左侧', color: 'var(--wg-accent)' },
  'right-only': { label: '仅右侧', color: 'var(--wg-ai-to)' },
  'different-size': { label: '大小不同', color: 'var(--wg-danger)' },
  'newer-left': { label: '左侧更新', color: 'var(--wg-ok)' },
  'newer-right': { label: '右侧更新', color: 'var(--wg-warn)' },
}

const STATUS_ORDER: CompareStatus[] = [
  'different-size',
  'newer-left',
  'newer-right',
  'left-only',
  'right-only',
  'same',
]

/** 最多渲染多少行；超过时提示用筛选缩小范围，而不是把 DOM 拖垮。 */
const MAX_ROWS = 500

/** 两侧绝对路径拼接，兼容 Windows 与 POSIX 分隔符。 */
function joinWithRoot(root: string, relative: string): string {
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  const trimmed = root.replace(/[\\/]+$/, '')
  return `${trimmed}${separator}${relative.split('/').join(separator)}`
}

function basenameOf(target: string): string {
  const normalized = target.replace(/[\\/]+$/, '')
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

function formatSize(size: number | undefined): string {
  if (typeof size !== 'number') return '—'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

function formatTime(modified: number | undefined): string {
  if (typeof modified !== 'number' || !Number.isFinite(modified)) return '—'
  try {
    return new Date(modified).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return '—'
  }
}

const smallButton = {
  padding: '3px 10px',
  fontSize: 12,
  color: 'var(--wg-text)',
  background: 'var(--wg-bg-hover)',
  border: '1px solid var(--wg-border)',
  borderRadius: 'var(--wg-radius-sm)',
  cursor: 'pointer',
} as const

/** 对比状态点：一个小色块，表格里比文字扫得更快。 */
function StatusDot({ status }: { status: CompareStatus }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: 7,
        height: 7,
        borderRadius: '50%',
        background: STATUS_META[status].color,
        display: 'inline-block',
        flexShrink: 0,
      }}
    />
  )
}

/** 对比图标：两段叠放的列，暗示"并排看"。 */
function CompareGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="1.2" y="2" width="5.2" height="12" rx="1" stroke="currentColor" strokeWidth="1.2" />
      <rect x="9.6" y="2" width="5.2" height="12" rx="1" stroke="currentColor" strokeWidth="1.2" />
      <path d="M7.2 5.2h1.6M7.2 8h1.6M7.2 10.8h1.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

export default function ComparePanel() {
  const request = useCompareRequest()
  const [result, setResult] = useState<CompareDirsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [onlyDiff, setOnlyDiff] = useState(true)
  const [selected, setSelected] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [diffTarget, setDiffTarget] = useState<{ left: string; right: string; label: string } | null>(null)
  const diffTargetRef = useRef(diffTarget)
  diffTargetRef.current = diffTarget

  // 打开时拉一次对比；重新对比通过 reloadKey 重跑。
  useEffect(() => {
    if (!request) {
      setResult(null)
      setSelected(null)
      setDiffTarget(null)
      setError(null)
      return
    }

    let cancelled = false
    setLoading(true)
    setError(null)
    setSelected(null)
    void compareDirectories(request.left, request.right).then((next) => {
      if (cancelled) return
      setLoading(false)
      if (!next.ok || !next.entries || !next.summary) {
        setResult(null)
        setError(next.error ?? '对比失败')
        return
      }
      setResult(next)
    })
    return () => {
      cancelled = true
    }
  }, [request, reloadKey])

  // Escape 关闭面板；打开文本差异时让 TextDiff 自己处理，避免一次按键关两层。
  useEffect(() => {
    if (!request) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !diffTargetRef.current) closeCompare()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [request])

  const entries = result?.entries ?? []
  const summary = result?.summary ?? { same: 0, leftOnly: 0, rightOnly: 0, differ: 0, total: 0 }

  const visible = useMemo(() => {
    const filtered = onlyDiff ? entries.filter((entry) => entry.status !== 'same') : entries
    // 差异行按"更值得看"的顺序排，其余保持路径序（compare.cjs 已排好）。
    return [...filtered].sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status))
  }, [entries, onlyDiff])

  if (!request) return null

  const shownRows = visible.slice(0, MAX_ROWS)
  const hiddenRows = visible.length - shownRows.length
  const selectedEntry = entries.find((entry) => entry.path === selected) ?? null
  const canDiff = Boolean(selectedEntry && selectedEntry.left && selectedEntry.right)

  const openTextDiff = (entry: CompareEntry) => {
    if (!entry.left || !entry.right) return
    setDiffTarget({
      left: joinWithRoot(request.left, entry.path),
      right: joinWithRoot(request.right, entry.path),
      label: entry.path,
    })
  }

  return (
    <>
      <div
        style={{ position: 'fixed', inset: 0, zIndex: 78, background: 'var(--wg-scrim)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        onMouseDown={closeCompare}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="目录对比"
          data-testid="compare-panel"
          onMouseDown={(event) => event.stopPropagation()}
          style={{
            width: 'min(1120px, 94vw)',
            height: 'min(760px, 88vh)',
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--wg-bg-raised)',
            border: '1px solid var(--wg-border-strong)',
            borderRadius: 'var(--wg-radius-lg)',
            boxShadow: 'var(--wg-shadow)',
            color: 'var(--wg-text)',
            fontFamily: 'var(--wg-font-sans)',
            overflow: 'hidden',
          }}
        >
          {/* 标题栏：两侧路径就是这块面板的"地址"。 */}
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
              padding: '10px 12px',
              borderBottom: '1px solid var(--wg-border)',
              flexShrink: 0,
            }}
          >
            <span style={{ color: 'var(--wg-ai-to)', display: 'inline-flex', marginTop: 1 }}>
              <CompareGlyph />
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>目录对比</div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12,
                  color: 'var(--wg-text-muted)',
                  marginTop: 3,
                }}
              >
                <span title={request.left} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '44%' }}>
                  {request.left}
                </span>
                <span style={{ color: 'var(--wg-text-faint)', flexShrink: 0 }}>↔</span>
                <span title={request.right} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '44%' }}>
                  {request.right}
                </span>
              </div>
            </div>
            <button
              type="button"
              className="iconbtn"
              aria-label="关闭目录对比"
              title="关闭 (Esc)"
              onClick={closeCompare}
              style={{ flexShrink: 0 }}
            >
              <XIcon size={13} />
            </button>
          </div>

          {/* 汇总：四个数字就是这块面板的结论。 */}
          <div style={{ display: 'flex', gap: 8, padding: '8px 12px', flexShrink: 0, flexWrap: 'wrap' }}>
            {[
              { label: '相同', value: summary.same, color: 'var(--wg-text-muted)' },
              { label: '仅左侧', value: summary.leftOnly, color: 'var(--wg-accent)' },
              { label: '仅右侧', value: summary.rightOnly, color: 'var(--wg-ai-to)' },
              { label: '不同', value: summary.differ, color: 'var(--wg-danger)' },
            ].map((item) => (
              <div
                key={item.label}
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 6,
                  padding: '4px 10px',
                  background: 'var(--wg-bg-sunken)',
                  border: '1px solid var(--wg-border)',
                  borderRadius: 'var(--wg-radius-md)',
                  fontSize: 12,
                  color: 'var(--wg-text-muted)',
                }}
              >
                <span style={{ fontSize: 15, fontWeight: 600, color: item.color, fontVariantNumeric: 'tabular-nums' }}>
                  {item.value}
                </span>
                {item.label}
              </div>
            ))}
            <span style={{ flex: 1 }} />
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12,
                color: 'var(--wg-text-muted)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <input type="checkbox" checked={onlyDiff} onChange={(event) => setOnlyDiff(event.target.checked)} />
              仅看差异
            </label>
            <button type="button" style={smallButton} onClick={() => setReloadKey((value) => value + 1)} disabled={loading}>
              重新对比
            </button>
          </div>

          {/* 条目表格 */}
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--wg-border)' }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '96px 1fr 110px 110px',
                gap: 8,
                padding: '5px 12px',
                fontSize: 11,
                color: 'var(--wg-text-faint)',
                borderBottom: '1px solid var(--wg-border)',
                background: 'var(--wg-bg-sunken)',
                flexShrink: 0,
              }}
            >
              <span>状态</span>
              <span>相对路径</span>
              <span style={{ textAlign: 'right' }}>左侧大小</span>
              <span style={{ textAlign: 'right' }}>右侧大小</span>
            </div>

            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
              {loading && (
                <div style={{ padding: '18px 12px', color: 'var(--wg-text-muted)', fontSize: 13 }}>正在对比…</div>
              )}
              {!loading && error && (
                <div style={{ padding: '18px 12px', color: 'var(--wg-danger)', fontSize: 13 }}>{error}</div>
              )}
              {!loading && !error && visible.length === 0 && (
                <div style={{ padding: '18px 12px', color: 'var(--wg-text-muted)', fontSize: 13 }}>
                  {onlyDiff ? '两侧目录没有差异。' : '两侧目录都是空的。'}
                </div>
              )}

              {!loading &&
                !error &&
                shownRows.map((entry) => {
                  const meta = STATUS_META[entry.status]
                  const isSelected = entry.path === selected
                  return (
                    <div
                      key={entry.path}
                      role="button"
                      tabIndex={0}
                      aria-label={`${entry.path}（${meta.label}）`}
                      aria-pressed={isSelected}
                      title={entry.path}
                      onClick={() => setSelected(entry.path)}
                      onDoubleClick={() => openTextDiff(entry)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          setSelected(entry.path)
                        }
                      }}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '96px 1fr 110px 110px',
                        gap: 8,
                        alignItems: 'center',
                        padding: '3px 12px',
                        fontSize: 12,
                        cursor: 'pointer',
                        background: isSelected ? 'var(--wg-bg-selected)' : 'transparent',
                        borderLeft: `2px solid ${isSelected ? meta.color : 'transparent'}`,
                      }}
                      onMouseEnter={(event) => {
                        if (!isSelected) event.currentTarget.style.background = 'var(--wg-bg-hover)'
                      }}
                      onMouseLeave={(event) => {
                        event.currentTarget.style.background = isSelected ? 'var(--wg-bg-selected)' : 'transparent'
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: meta.color, fontWeight: 500 }}>
                        <StatusDot status={entry.status} />
                        {meta.label}
                      </span>
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontFamily: 'var(--wg-font-mono)',
                          color: entry.status === 'same' ? 'var(--wg-text-muted)' : 'var(--wg-text)',
                        }}
                      >
                        {entry.path}
                      </span>
                      <span style={{ textAlign: 'right', color: 'var(--wg-text-faint)', fontVariantNumeric: 'tabular-nums' }}>
                        {formatSize(entry.left?.size)}
                      </span>
                      <span style={{ textAlign: 'right', color: 'var(--wg-text-faint)', fontVariantNumeric: 'tabular-nums' }}>
                        {formatSize(entry.right?.size)}
                      </span>
                    </div>
                  )
                })}

              {!loading && !error && hiddenRows > 0 && (
                <div style={{ padding: '10px 12px', color: 'var(--wg-text-faint)', fontSize: 12 }}>
                  还有 {hiddenRows} 条未显示（面板最多渲染 {MAX_ROWS} 行；用"仅看差异"缩小范围）。
                </div>
              )}
            </div>
          </div>

          {/* 选中条目：两侧的大小与修改时间，以及打开文本差异的入口。 */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '8px 12px',
              borderTop: '1px solid var(--wg-border)',
              background: 'var(--wg-bg-sunken)',
              fontSize: 12,
              color: 'var(--wg-text-muted)',
              flexShrink: 0,
              minHeight: 38,
            }}
          >
            {selectedEntry ? (
              <>
                <span
                  title={selectedEntry.path}
                  style={{ fontFamily: 'var(--wg-font-mono)', color: 'var(--wg-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '40%' }}
                >
                  {basenameOf(selectedEntry.path)}
                </span>
                <span>左：{formatSize(selectedEntry.left?.size)} · {formatTime(selectedEntry.left?.modified)}</span>
                <span>右：{formatSize(selectedEntry.right?.size)} · {formatTime(selectedEntry.right?.modified)}</span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  style={{ ...smallButton, color: canDiff ? 'var(--wg-accent-text)' : 'var(--wg-text-faint)', background: canDiff ? 'var(--wg-accent)' : 'var(--wg-bg-hover)', borderColor: canDiff ? 'var(--wg-accent)' : 'var(--wg-border)' }}
                  disabled={!canDiff}
                  title={canDiff ? '打开行级文本差异' : '只有两侧都存在的文件才能做文本差异'}
                  onClick={() => {
                    if (selectedEntry) openTextDiff(selectedEntry)
                  }}
                >
                  查看文本差异
                </button>
              </>
            ) : (
              <span>选中一行查看两侧详情；两侧都存在的文件可以双击打开文本差异。</span>
            )}
            {result?.truncated && (
              <span style={{ color: 'var(--wg-warn)' }}>
                结果被截断（{result.truncatedReason ?? '上限'}），不是完整对比
              </span>
            )}
            {result && !result.truncated && result.unreadable ? (
              <span style={{ color: 'var(--wg-warn)' }}>{result.unreadable} 个路径不可读，已跳过</span>
            ) : null}
          </div>
        </div>
      </div>

      {diffTarget && (
        <TextDiff
          left={diffTarget.left}
          right={diffTarget.right}
          leftLabel={`左：${diffTarget.label}`}
          rightLabel={`右：${diffTarget.label}`}
          onClose={() => setDiffTarget(null)}
        />
      )}
    </>
  )
}
