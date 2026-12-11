import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { diffTextFiles, type DiffHunk, type TextDiffResult } from '../core/fs-bridge'
import { XIcon } from './icons'

/**
 * 文本差异视图。
 *
 * 两种读法：
 *   并排（split）—— 左边原文、右边新文，删除/新增成对的行对齐在同一行；
 *   统一（unified）—— 传统 patch 形态，一行一个前缀。
 * 差异按行渲染；行内字符级高亮是下一步的事（见下方 TODO），整行着色已经足够
 * 让"哪几行变了"一眼可见。
 *
 * 数据来自 compare.cjs 的行级 LCS，这里只做排版：算法与视图分开，才能各自验收。
 */

export interface TextDiffProps {
  left: string
  right: string
  leftLabel?: string
  rightLabel?: string
  onClose: () => void
}

type ViewMode = 'split' | 'unified'

interface SplitRow {
  kind: 'equal' | 'remove' | 'add' | 'change'
  leftNo: number | null
  rightNo: number | null
  left: string | null
  right: string | null
}

interface UnifiedRow {
  kind: 'equal' | 'remove' | 'add'
  oldNo: number | null
  newNo: number | null
  text: string
}


/**
 * 行内字符级高亮：只标出"实际改动的那一段"。
 *
 * 用公共前后缀而不是完整 LCS：并排视图里两行本来就已经配对好了，用户要的是
 * "这行的哪几个字变了"。前后缀剪枝对此足够，代价是 O(n) 而不是 O(n·m)，
 * 而且不会在一行里产生一堆碎片化的高亮段。
 */
function changedSegments(a: string, b: string): { left: Segment[]; right: Segment[] } {
  let prefix = 0
  const limit = Math.min(a.length, b.length)
  while (prefix < limit && a[prefix] === b[prefix]) prefix += 1

  let suffix = 0
  while (
    suffix < limit - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const split = (text: string): Segment[] => [
    { text: text.slice(0, prefix), changed: false },
    { text: text.slice(prefix, text.length - suffix), changed: true },
    { text: text.slice(text.length - suffix), changed: false },
  ].filter((segment) => segment.text.length > 0)

  return { left: split(a), right: split(b) }
}

interface Segment {
  text: string
  changed: boolean
}

/** 把一段带标记的文本渲染成 span 序列。 */
function renderSegments(segments: Segment[], changedStyle: CSSProperties, baseStyle: CSSProperties) {
  return segments.map((segment, index) =>
    segment.changed ? (
      <span key={index} style={{ ...baseStyle, ...changedStyle }}>
        {segment.text}
      </span>
    ) : (
      <span key={index} style={baseStyle}>
        {segment.text}
      </span>
    ),
  )
}
/** 失败原因翻译成用户能理解的一句话。 */
const REASON_TEXT: Record<string, string> = {
  'not-text': '二进制文件不做文本差异（前 8KB 含 NUL 字节）。',
  'too-large': '文件超过 1MB，暂不做行级差异。',
  'too-long': '文件超过 5000 行，暂不做行级差异。',
  'not-found': '文件读不到，可能已被移走或没有权限。',
  'not-allowed': '路径不在允许浏览的根目录内。',
  'not-a-file': '不是普通文件。',
}

/**
 * 并排视图的行：连续的 remove 块与紧随其后的 add 块按行配对。
 *
 * 配对是并排视图的关键：`-old` / `+new` 各占一行会让左右两列对不齐，"这一行改成了
 * 什么"就要靠人眼在两条滚动位置之间来回找。配对后两列的行号仍然各自递增。
 */
function buildSplitRows(hunks: DiffHunk[]): SplitRow[] {
  const rows: SplitRow[] = []
  let leftNo = 1
  let rightNo = 1

  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index]
    if (hunk.type === 'equal') {
      for (const line of hunk.lines) {
        rows.push({ kind: 'equal', leftNo: leftNo++, rightNo: rightNo++, left: line, right: line })
      }
      continue
    }

    if (hunk.type === 'remove') {
      const next = hunks[index + 1]
      const adds = next && next.type === 'add' ? next.lines : []
      for (let k = 0; k < hunk.lines.length; k += 1) {
        const hasAdd = k < adds.length
        rows.push({
          kind: hasAdd ? 'change' : 'remove',
          leftNo: leftNo++,
          rightNo: hasAdd ? rightNo++ : null,
          left: hunk.lines[k],
          right: hasAdd ? adds[k] : null,
        })
      }
      for (let k = hunk.lines.length; k < adds.length; k += 1) {
        rows.push({ kind: 'add', leftNo: null, rightNo: rightNo++, left: null, right: adds[k] })
      }
      if (adds.length) index += 1
      continue
    }

    for (const line of hunk.lines) {
      rows.push({ kind: 'add', leftNo: null, rightNo: rightNo++, left: null, right: line })
    }
  }

  return rows
}

/** 统一视图的行：保留两侧行号，删除只推进左侧，新增只推进右侧。 */
function buildUnifiedRows(hunks: DiffHunk[]): UnifiedRow[] {
  const rows: UnifiedRow[] = []
  let oldNo = 1
  let newNo = 1

  for (const hunk of hunks) {
    if (hunk.type === 'equal') {
      for (const line of hunk.lines) rows.push({ kind: 'equal', oldNo: oldNo++, newNo: newNo++, text: line })
      continue
    }
    if (hunk.type === 'remove') {
      for (const line of hunk.lines) rows.push({ kind: 'remove', oldNo: oldNo++, newNo: null, text: line })
      continue
    }
    for (const line of hunk.lines) rows.push({ kind: 'add', oldNo: null, newNo: newNo++, text: line })
  }

  return rows
}

const changedBackground = 'var(--wg-bg-sunken)'
const markerColor: Record<UnifiedRow['kind'], string> = {
  equal: 'var(--wg-text-faint)',
  remove: 'var(--wg-danger)',
  add: 'var(--wg-ok)',
}

const lineNumberStyle = {
  color: 'var(--wg-text-faint)',
  textAlign: 'right',
  paddingRight: 8,
  paddingLeft: 6,
  userSelect: 'none',
  fontVariantNumeric: 'tabular-nums',
  borderRight: '1px solid var(--wg-border)',
  flexShrink: 0,
} as const

export default function TextDiff({ left, right, leftLabel, rightLabel, onClose }: TextDiffProps) {
  const [mode, setMode] = useState<ViewMode>('split')
  const [result, setResult] = useState<TextDiffResult | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setResult(null)
    void diffTextFiles(left, right).then((next) => {
      if (cancelled) return
      setResult(next)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [left, right])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const splitRows = useMemo(() => (result?.ok && result.hunks ? buildSplitRows(result.hunks) : []), [result])
  const unifiedRows = useMemo(() => (result?.ok && result.hunks ? buildUnifiedRows(result.hunks) : []), [result])
  const stats = result?.stats

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 82,
        background: 'var(--wg-scrim)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
      onMouseDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="文本差异"
        data-testid="text-diff"
        onMouseDown={(event) => event.stopPropagation()}
        style={{
          width: 'min(1180px, 95vw)',
          height: 'min(780px, 90vh)',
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
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '9px 12px',
            borderBottom: '1px solid var(--wg-border)',
            flexShrink: 0,
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>文本差异</div>
            <div
              style={{
                display: 'flex',
                gap: 8,
                fontSize: 12,
                color: 'var(--wg-text-muted)',
                marginTop: 2,
                overflow: 'hidden',
              }}
            >
              <span title={left} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '46%' }}>
                {leftLabel ?? left}
              </span>
              <span style={{ color: 'var(--wg-text-faint)' }}>↔</span>
              <span title={right} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '46%' }}>
                {rightLabel ?? right}
              </span>
            </div>
          </div>

          {stats && (
            <span
              style={{
                fontSize: 12,
                color: 'var(--wg-text-muted)',
                fontVariantNumeric: 'tabular-nums',
                whiteSpace: 'nowrap',
              }}
            >
              <span style={{ color: 'var(--wg-ok)' }}>+{stats.added}</span>
              <span style={{ margin: '0 4px', color: 'var(--wg-text-faint)' }}>·</span>
              <span style={{ color: 'var(--wg-danger)' }}>−{stats.removed}</span>
            </span>
          )}

          <div style={{ display: 'inline-flex', gap: 4 }} role="group" aria-label="差异视图模式">
            {(
              [
                { id: 'split' as ViewMode, label: '并排' },
                { id: 'unified' as ViewMode, label: '统一' },
              ]
            ).map((option) => {
              const active = mode === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setMode(option.id)}
                  style={{
                    padding: '3px 10px',
                    fontSize: 12,
                    cursor: 'pointer',
                    color: active ? 'var(--wg-accent-text)' : 'var(--wg-text-muted)',
                    background: active ? 'var(--wg-accent)' : 'var(--wg-bg-hover)',
                    border: `1px solid ${active ? 'var(--wg-accent)' : 'var(--wg-border)'}`,
                    borderRadius: 'var(--wg-radius-sm)',
                  }}
                >
                  {option.label}
                </button>
              )
            })}
          </div>

          <button type="button" className="iconbtn" aria-label="关闭文本差异" title="关闭 (Esc)" onClick={onClose}>
            <XIcon size={13} />
          </button>
        </div>

        <div style={{ flex: 1, minHeight: 0, overflow: 'auto', fontFamily: 'var(--wg-font-mono)', fontSize: 13 }}>
          {loading && (
            <div style={{ padding: '18px 14px', color: 'var(--wg-text-muted)', fontFamily: 'var(--wg-font-sans)' }}>
              正在计算差异…
            </div>
          )}

          {!loading && result && !result.ok && (
            <div style={{ padding: '18px 14px', color: 'var(--wg-danger)', fontFamily: 'var(--wg-font-sans)' }}>
              {REASON_TEXT[result.reason ?? ''] ?? result.error ?? '暂时无法比较这两个文件。'}
            </div>
          )}

          {!loading && result?.ok && result.identical && (
            <div style={{ padding: '18px 14px', color: 'var(--wg-text-muted)', fontFamily: 'var(--wg-font-sans)' }}>
              两侧内容完全一致（{stats?.linesLeft ?? 0} 行）。
            </div>
          )}

          {!loading && result?.ok && !result.identical && mode === 'split' && (
            <div>
              {splitRows.map((row, index) => (
                <div key={index} style={{ display: 'flex', lineHeight: 1.55 }}>
                  <span style={{ ...lineNumberStyle, width: 46 }}>{row.leftNo ?? ''}</span>
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      padding: '0 8px',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all',
                      color: row.kind === 'remove' || row.kind === 'change' ? 'var(--wg-danger)' : 'var(--wg-text)',
                      background: row.kind === 'remove' || row.kind === 'change' ? changedBackground : 'transparent',
                      borderLeft:
                        row.kind === 'remove' || row.kind === 'change'
                          ? '2px solid var(--wg-danger)'
                          : '2px solid transparent',
                    }}
                  >
                    {row.kind === 'change' && row.left !== null && row.right !== null
                      ? renderSegments(
                          changedSegments(row.left, row.right).left,
                          { background: 'var(--wg-danger-soft, rgba(220, 80, 80, 0.38))' },
                          {},
                        )
                      : row.left ?? ''}
                  </span>
                  <span style={{ ...lineNumberStyle, width: 46 }}>{row.rightNo ?? ''}</span>
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      padding: '0 8px',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all',
                      color: row.kind === 'add' || row.kind === 'change' ? 'var(--wg-ok)' : 'var(--wg-text)',
                      background: row.kind === 'add' || row.kind === 'change' ? changedBackground : 'transparent',
                      borderLeft:
                        row.kind === 'add' || row.kind === 'change'
                          ? '2px solid var(--wg-ok)'
                          : '2px solid transparent',
                    }}
                  >
                    {row.kind === 'change' && row.left !== null && row.right !== null
                      ? renderSegments(
                          changedSegments(row.left, row.right).right,
                          { background: 'var(--wg-ok-soft, rgba(90, 200, 120, 0.38))' },
                          {},
                        )
                      : row.right ?? ''}
                  </span>
                </div>
              ))}
            </div>
          )}

          {!loading && result?.ok && !result.identical && mode === 'unified' && (
            <div>
              {unifiedRows.map((row, index) => (
                // TODO(task-33+): 行内字符级高亮（先在行内做 LCS，把未变化的前后缀
                // 标成普通色）。目前只按行着色；行内 diff 会显著增加渲染量，等有
                // 真实长行需求再做。
                <div key={index} style={{ display: 'flex', lineHeight: 1.55 }}>
                  <span style={{ ...lineNumberStyle, width: 46 }}>{row.oldNo ?? ''}</span>
                  <span style={{ ...lineNumberStyle, width: 46 }}>{row.newNo ?? ''}</span>
                  <span style={{ width: 16, textAlign: 'center', color: markerColor[row.kind], flexShrink: 0, userSelect: 'none' }}>
                    {row.kind === 'remove' ? '−' : row.kind === 'add' ? '+' : ''}
                  </span>
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      padding: '0 8px',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all',
                      color: markerColor[row.kind],
                      background: row.kind === 'equal' ? 'transparent' : changedBackground,
                    }}
                  >
                    {row.text}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div
          style={{
            padding: '6px 12px',
            borderTop: '1px solid var(--wg-border)',
            fontSize: 12,
            color: 'var(--wg-text-faint)',
            flexShrink: 0,
          }}
        >
          行级 LCS（Hirschberg 线性空间）；绿色为新增行，红色为删除行。整行着色，行内高亮待补。
        </div>
      </div>
    </div>
  )
}
