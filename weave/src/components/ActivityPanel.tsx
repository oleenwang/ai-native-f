import { useCallback, useEffect, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { basename } from '../core/location'
import { isElectron, readAuditEntries, type AuditEntry, type UndoEntry, type UndoKind } from '../core/fs-bridge'

/**
 * 活动面板：撤销 + AI 审计。
 *
 * 一个浮层而不是一个窗格：它回答的是"刚才发生了什么"，看完就关，不该和文件
 * 窗格抢空间。入口在状态栏的「活动」。
 *
 * 两条硬规则：
 *   1. **诚实**。没有记录就说没有；读失败就说读不到。这个面板的价值在于可信，
 *      一条编出来的"已撤销"比空列表糟糕得多。
 *   2. **删除不可逆就直说**。文件已经进系统回收站，进程内还原不了；写
 *      `reversible:false` 并告诉用户去哪找，而不是给一个按了也没用的按钮。
 */

/** 动作的中文名与颜色。颜色只用主题变量，深浅两个主题都能读。 */
const KIND_META: Record<UndoKind, { label: string; tone: string }> = {
  move: { label: '移动', tone: 'var(--wg-accent)' },
  rename: { label: '重命名', tone: 'var(--wg-accent)' },
  newFolder: { label: '新建文件夹', tone: 'var(--wg-ok)' },
  delete: { label: '删除', tone: 'var(--wg-danger)' },
}

const OUTCOME_META: Record<string, { label: string; tone: string }> = {
  ok: { label: '成功', tone: 'var(--wg-ok)' },
  denied: { label: '被拒绝', tone: 'var(--wg-warn)' },
  failed: { label: '失败', tone: 'var(--wg-danger)' },
}

/** 今天的记录只显示时分秒；跨天补上月日，不然"14:02"看不出是哪天。 */
function formatAt(at?: string | null): string {
  if (!at) return '—'
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return String(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const sameDay = date.toDateString() === new Date().toDateString()
  return sameDay ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
}

/** 一条记录"动了哪个路径"。用绝对路径；显示可以截断，记录本身不截断。 */
function entryPaths(entry: UndoEntry): string {
  const before = entry.before ?? {}
  const after = entry.after ?? {}
  switch (entry.kind) {
    case 'move':
      return `${String(before.from ?? '')} → ${String(after.to ?? '')}`
    case 'rename':
      return `${String(before.path ?? '')} → ${String(after.path ?? '')}`
    case 'newFolder':
      return String(after.path ?? before.parent ?? '')
    case 'delete': {
      const paths = Array.isArray(before.paths) ? before.paths.map(String) : []
      return paths.join('、')
    }
    default:
      return ''
  }
}

/** 一行里放得下的摘要：重命名/移动只显示名字，完整路径放 title。 */
function entrySummary(entry: UndoEntry): string {
  const before = entry.before ?? {}
  const after = entry.after ?? {}
  if (entry.kind === 'move') return `${basename(String(before.from ?? ''))} → ${basename(String(after.to ?? ''))}`
  if (entry.kind === 'rename')
    return `${String(before.name ?? basename(String(before.path ?? '')))} → ${String(
      after.name ?? basename(String(after.path ?? '')),
    )}`
  if (entry.kind === 'newFolder') return String(after.name ?? basename(String(after.path ?? '')))
  const paths = Array.isArray(before.paths) ? before.paths.map(String) : []
  return paths.length > 1 ? `${paths.map((item) => basename(item)).slice(0, 2).join('、')} 等 ${paths.length} 项` : paths.map((item) => basename(item)).join('')
}

function deleteHint(entry: UndoEntry): string {
  const paths = Array.isArray(entry.before?.paths) ? entry.before.paths.map(String) : []
  const count = paths.length || 1
  return `${count > 1 ? `${count} 项已` : '文件已'}移到系统回收站，请到回收站还原`
}

/* ---------------------------------------------------------------- 图标 */

function IconPulse() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M1 8h3l2-5 3 10 2-5h4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function IconRefresh() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" strokeLinecap="round" />
      <path d="M13.5 2.5V5h-2.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function IconClose() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
    </svg>
  )
}

function IconUndo() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M5 4L2 7l3 3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2 7h7a4 4 0 0 1 0 8H7" strokeLinecap="round" />
    </svg>
  )
}

/* ---------------------------------------------------------------- 面板 */

export default function ActivityPanel() {
  const state = useStoreSnapshot()
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [auditLoading, setAuditLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)

  const loadAudit = useCallback(() => {
    setAuditLoading(true)
    void readAuditEntries(60)
      .then((entries) => setAudit(entries))
      .finally(() => setAuditLoading(false))
  }, [])

  const refreshAll = useCallback(() => {
    void store.refreshUndoEntries()
    loadAudit()
  }, [loadAudit])

  useEffect(() => {
    refreshAll()
  }, [refreshAll])

  // Escape 收起浮层：它是"看一眼"的界面，不该挡住用户继续按键盘。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') store.setActivityOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const undoOne = async (id: string) => {
    setBusyId(id)
    try {
      await store.undoByEntryId(id)
    } finally {
      setBusyId(null)
    }
  }

  const folder = (() => {
    const active = state.panes.find((pane) => pane.id === state.activePaneId)
    const pane = active?.kind === 'files' ? active : state.panes.find((item) => item.kind === 'files')
    return pane?.files?.path ?? ''
  })()
  const entries = state.undoEntries

  // 面板开着时切目录：立刻读新目录的记录。留着上一个目录的列表会让"撤销"
  // 看起来作用在错误的文件夹上。
  useEffect(() => {
    if (folder) void store.refreshUndoEntries(folder)
  }, [folder])

  return (
    <section
      data-testid="activity-panel"
      aria-label="活动：撤销与 AI 审计"
      style={{
        position: 'fixed',
        right: 14,
        bottom: 'calc(var(--wg-status-h) + 10px)',
        width: 'min(620px, 94vw)',
        maxHeight: 'min(70vh, 620px)',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--wg-bg-raised)',
        border: '1px solid var(--wg-border-strong)',
        borderRadius: 'var(--wg-radius-lg)',
        boxShadow: 'var(--wg-shadow)',
        zIndex: 68,
        overflow: 'hidden',
        fontSize: 12,
        color: 'var(--wg-text)',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 12px',
          borderBottom: '1px solid var(--wg-border)',
          background: 'var(--wg-bg-sunken)',
        }}
      >
        <span style={{ display: 'inline-flex', color: 'var(--wg-accent)' }}>
          <IconPulse />
        </span>
        <span style={{ fontWeight: 600 }}>活动</span>
        <span style={{ color: 'var(--wg-text-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          撤销 · AI 审计
        </span>
        <div style={{ flex: 1 }} />
        <button className="iconbtn" title="刷新" aria-label="刷新活动记录" data-testid="activity-refresh" onClick={refreshAll}>
          <IconRefresh />
        </button>
        <button
          className="iconbtn"
          title="关闭"
          aria-label="关闭活动面板"
          data-testid="activity-close"
          onClick={() => store.setActivityOpen(false)}
        >
          <IconClose />
        </button>
      </header>

      <div style={{ overflow: 'auto', padding: '10px 12px 12px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* ---- 1. 可撤销 / 最近操作 ---- */}
        <section data-testid="activity-undo-section" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span style={{ fontWeight: 600 }}>可撤销</span>
            <span style={{ color: 'var(--wg-text-faint)', fontSize: 11 }}>
              {folder ? `当前文件夹：${folder}` : '当前窗格不是文件夹'}
            </span>
            <div style={{ flex: 1 }} />
            <span style={{ color: 'var(--wg-text-faint)', fontSize: 11 }}>{entries.length ? `${entries.length} 条` : ''}</span>
          </div>

          {!isElectron() && (
            <div className="hint">浏览器原型没有真实文件，撤销记录为空。</div>
          )}

          {isElectron() && state.undoLoading && entries.length === 0 && (
            <div className="hint">正在读取撤销记录…</div>
          )}

          {isElectron() && !state.undoLoading && entries.length === 0 && (
            <div data-testid="activity-undo-empty" className="hint" style={{ lineHeight: 1.7 }}>
              还没有可撤销的操作（撤销历史是全局的，跨目录都在这里）。
              <br />
              移动、重命名或新建文件夹之后，这里会出现记录（Ctrl+Z 撤销最近一条）。
              <br />
              删除也会出现在这里，但会标成「不可撤销」——文件已进系统回收站。
            </div>
          )}

          {entries.map((entry) => {
            const meta = KIND_META[entry.kind] ?? { label: String(entry.kind), tone: 'var(--wg-text-muted)' }
            const irreversible = entry.reversible === false || entry.kind === 'delete'
            const summary = entrySummary(entry)
            return (
              <div
                key={entry.id}
                data-testid="activity-undo-row"
                data-kind={entry.kind}
                data-undone={entry.undone ? 'true' : 'false'}
                title={entryPaths(entry)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '5px 8px',
                  border: '1px solid var(--wg-border)',
                  borderRadius: 'var(--wg-radius-sm)',
                  background: entry.undone ? 'var(--wg-bg-sunken)' : 'var(--wg-bg)',
                  opacity: entry.undone ? 0.62 : 1,
                }}
              >
                <span style={{ color: 'var(--wg-text-faint)', fontFamily: 'var(--wg-font-mono)', fontSize: 10.5, width: 62, flex: '0 0 auto' }}>
                  {formatAt(entry.at)}
                </span>
                <span style={{ color: meta.tone, fontSize: 11, width: 64, flex: '0 0 auto' }}>{meta.label}</span>
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontFamily: 'var(--wg-font-mono)',
                    fontSize: 11.5,
                  }}
                >
                  {summary || '（无路径）'}
                </span>

                {entry.undone ? (
                  <span data-testid="activity-undone" style={{ color: 'var(--wg-text-faint)', fontSize: 11, flex: '0 0 auto' }}>
                    已撤销
                  </span>
                ) : irreversible ? (
                  <span
                    data-testid="activity-irreversible"
                    title={deleteHint(entry)}
                    style={{ color: 'var(--wg-danger)', fontSize: 10.5, flex: '0 0 auto', maxWidth: 190, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    不可撤销 · 去回收站
                  </span>
                ) : (
                  <button
                    className="iconbtn"
                    data-testid="activity-undo-btn"
                    disabled={busyId === entry.id}
                    title={`撤销这条：${entryPaths(entry)}`}
                    onClick={() => void undoOne(entry.id)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, height: 22, flex: '0 0 auto' }}
                  >
                    <IconUndo />
                    {busyId === entry.id ? '撤销中…' : '撤销'}
                  </button>
                )}
              </div>
            )
          })}
        </section>

        {/* ---- 2. AI 审计 ---- */}
        <section data-testid="activity-audit-section" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span style={{ fontWeight: 600 }}>AI 审计</span>
            <span style={{ color: 'var(--wg-text-faint)', fontSize: 11 }}>谁在何时对哪个目标做了什么、结果如何</span>
            <div style={{ flex: 1 }} />
            <span style={{ color: 'var(--wg-text-faint)', fontSize: 11 }}>{audit.length ? `今天 ${audit.length} 条` : ''}</span>
          </div>

          {!isElectron() && <div className="hint">浏览器原型不读取审计日志。</div>}
          {isElectron() && auditLoading && audit.length === 0 && <div className="hint">正在读取审计记录…</div>}
          {isElectron() && !auditLoading && audit.length === 0 && (
            <div data-testid="activity-audit-empty" className="hint" style={{ lineHeight: 1.7 }}>
              今天还没有 AI 操作记录。
              <br />
              助手（MCP 客户端）通过 Weave 改文件、抓网页时，会在这里逐条留痕；没有记录就是没有发生过，这里不显示占位数据。
            </div>
          )}

          {audit.map((item, index) => {
            const outcome = OUTCOME_META[String(item.outcome ?? 'ok')] ?? OUTCOME_META.ok
            return (
              <div
                key={`${item.at ?? 'x'}-${index}`}
                data-testid="activity-audit-row"
                data-action={item.action}
                title={[item.target, item.detail].filter(Boolean).join('\n')}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '4px 8px',
                  border: '1px solid var(--wg-border)',
                  borderRadius: 'var(--wg-radius-sm)',
                  background: 'var(--wg-bg)',
                }}
              >
                <span style={{ color: 'var(--wg-text-faint)', fontFamily: 'var(--wg-font-mono)', fontSize: 10.5, width: 62, flex: '0 0 auto' }}>
                  {formatAt(item.at)}
                </span>
                <span style={{ color: outcome.tone, fontSize: 10.5, width: 44, flex: '0 0 auto' }}>{outcome.label}</span>
                <span style={{ fontFamily: 'var(--wg-font-mono)', fontSize: 11.5, flex: '0 0 auto', maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {item.action}
                </span>
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    color: 'var(--wg-text-muted)',
                    fontSize: 11,
                  }}
                >
                  {item.target ?? item.detail ?? ''}
                </span>
              </div>
            )
          })}
        </section>

        <div style={{ color: 'var(--wg-text-faint)', fontSize: 10.5, lineHeight: 1.7, borderTop: '1px solid var(--wg-border)', paddingTop: 8 }}>
          撤销只还原「移动 / 重命名 / 新建文件夹」；删除不可逆，请到系统回收站还原。
          <br />
          撤销历史是全局的（跨目录），存在应用数据目录下的 <code style={{ fontFamily: 'var(--wg-font-mono)' }}>undo/undo.log</code>，
          审计记录在 Weave 的 audit 目录，两者都不依赖本应用在线。
        </div>
      </div>
    </section>
  )
}
