import { useCallback, useEffect, useState } from 'react'
import { cancelJob, isElectron, listJobs, type JobEntry, type JobStatus } from '../core/fs-bridge'

/**
 * 任务面板：谁在跑、跑到哪、结果如何。
 *
 * 一个浮层，不是窗格：长操作可能横跨多个目录，把它塞进某个窗格会让"任务属于
 * 当前文件夹"这个错误印象变成界面事实。收起时只在右下角露一个胶囊（「任务 2
 * 进行中」），展开后显示进行中的进度条与已完成/失败/取消/中断的历史。
 *
 * 三条硬规则（和 ActivityPanel 一致）：
 *   1. **诚实**。没有任务就说没有；读失败就说读不到。不显示占位进度。
 *   2. **取消是请求，不是强杀**。按钮只发请求，执行方在安全点停下后才变成
 *      「已取消」；在此之前显示「取消中…」。强杀可能留下写了一半的文件/索引。
 *   3. **中断要明说**。重启后上次没跑完的任务是 interrupted，不是还在跑；
 *      面板必须如实写「上次没跑完」，否则用户会一直等一个已经不存在的任务。
 *
 * 数据来自主进程的 jobs.cjs（落盘在 <userData>/jobs/jobs.jsonl），组件只轮询
 * `window.weave.jobs.list()`，不自己维护一份影子状态。
 */

/** 任务状态的中文名与颜色。颜色只用主题变量，深浅两个主题都能读。 */
const STATUS_META: Record<JobStatus, { label: string; tone: string }> = {
  running: { label: '进行中', tone: 'var(--wg-accent)' },
  done: { label: '已完成', tone: 'var(--wg-ok)' },
  failed: { label: '失败', tone: 'var(--wg-danger)' },
  cancelled: { label: '已取消', tone: 'var(--wg-text-muted)' },
  interrupted: { label: '已中断', tone: 'var(--wg-warn)' },
}

/** 已知任务类型的中文名；未知类型直接显示 kind，不猜。 */
const KIND_LABEL: Record<string, string> = {
  index: '建索引',
  rename: '批量重命名',
  copy: '复制',
  move: '移动',
}

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind
}

/** 今天的任务只显示时分秒；跨天补上月日，否则「14:02」看不出是哪天。 */
function formatAt(at?: string | null): string {
  if (!at) return '—'
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return String(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const sameDay = date.toDateString() === new Date().toDateString()
  return sameDay ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
}

function progressText(job: JobEntry): string {
  if (!job.total) return '总量未知'
  return `${job.done} / ${job.total}`
}

/* ---------------------------------------------------------------- 图标 */

function IconTasks() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M2 4h1.6l.9 1.2L6.8 3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2 10h1.6l.9 1.2L6.8 9" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8.4 4.4h5.4M8.4 10.4h5.4" strokeLinecap="round" />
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

function IconRefresh() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" strokeLinecap="round" />
      <path d="M13.5 2.5V5h-2.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/* ---------------------------------------------------------------- 进度条 */

/**
 * 进度条。
 *
 * total 为 0（总量未知）时不画一个假的百分比：用斜纹表示「还在算」，并在旁边
 * 写「总量未知」。把不确定的进度画成 35% 是在编数据。
 */
function JobProgress({ job }: { job: JobEntry }) {
  const percent = job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : null
  return (
    <div
      data-testid="job-progress"
      data-percent={percent === null ? 'unknown' : String(percent)}
      title={percent === null ? '总量未知，进度不确定' : `${percent}%`}
      style={{
        height: 4,
        borderRadius: 2,
        overflow: 'hidden',
        background: 'var(--wg-bg-sunken)',
        border: '1px solid var(--wg-border)',
      }}
    >
      {percent === null ? (
        <div
          style={{
            height: '100%',
            width: '100%',
            opacity: 0.55,
            background:
              'repeating-linear-gradient(90deg, var(--wg-accent) 0 6px, transparent 6px 12px)',
          }}
        />
      ) : (
        <div style={{ height: '100%', width: `${percent}%`, background: 'var(--wg-accent)', transition: 'width .3s' }} />
      )}
    </div>
  )
}

/* ---------------------------------------------------------------- 一行 */

function JobRow({
  job,
  busyId,
  onCancel,
}: {
  job: JobEntry
  busyId: string | null
  onCancel: (id: string) => void
}) {
  const meta = STATUS_META[job.status] ?? STATUS_META.running
  const running = job.status === 'running'
  const cancelling = running && job.cancelRequested
  const detail = job.error || job.message || job.detail || job.phase

  return (
    <div
      data-testid="job-row"
      data-job-id={job.id}
      data-kind={job.kind}
      data-status={job.status}
      data-cancel-requested={job.cancelRequested ? 'true' : 'false'}
      title={[job.title, job.phase, job.detail, job.message, job.error].filter(Boolean).join('\n')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        padding: '6px 8px',
        border: '1px solid var(--wg-border)',
        borderRadius: 'var(--wg-radius-sm)',
        background: 'var(--wg-bg)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <span style={{ color: meta.tone, fontSize: 10.5, flex: '0 0 auto', width: 48 }} data-testid="job-status">
          {cancelling ? '取消中…' : meta.label}
        </span>
        <span style={{ color: 'var(--wg-text-faint)', fontSize: 10.5, flex: '0 0 auto' }}>{kindLabel(job.kind)}</span>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          {job.title}
        </span>
        <span style={{ color: 'var(--wg-text-faint)', fontFamily: 'var(--wg-font-mono)', fontSize: 10.5, flex: '0 0 auto' }}>
          {formatAt(job.finishedAt ?? job.updatedAt)}
        </span>
        {running && (
          <button
            className="iconbtn"
            data-testid="job-cancel"
            disabled={cancelling || busyId === job.id}
            title={cancelling ? '取消请求已发出，等待执行方在安全点停下' : '请求取消：执行方会在安全点停下，不强制中断写盘'}
            aria-label={`取消任务 ${job.title}`}
            onClick={() => onCancel(job.id)}
            style={{ display: 'inline-flex', alignItems: 'center', height: 20, flex: '0 0 auto', fontSize: 11 }}
          >
            {cancelling ? '取消中…' : busyId === job.id ? '请求中…' : '取消'}
          </button>
        )}
      </div>

      {running && <JobProgress job={job} />}

      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: job.status === 'failed' ? 'var(--wg-danger)' : 'var(--wg-text-muted)',
            fontSize: 11,
          }}
          data-testid="job-detail"
        >
          {detail || (running ? '进行中…' : '（没有说明）')}
        </span>
        <span style={{ color: 'var(--wg-text-faint)', fontSize: 10.5, flex: '0 0 auto' }} data-testid="job-progress-text">
          {progressText(job)}
        </span>
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------- 面板 */

export interface JobPanelProps {
  /** 初始是否展开；默认收起，只在角落露一个任务胶囊。 */
  defaultOpen?: boolean
  /** 用户主动收起时回调（可选）。不传也不影响组件工作。 */
  onClose?: () => void
}

export default function JobPanel({ defaultOpen = false, onClose }: JobPanelProps) {
  const [expanded, setExpanded] = useState(defaultOpen)
  const [jobs, setJobs] = useState<JobEntry[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [hint, setHint] = useState('')

  const load = useCallback(async () => {
    const list = await listJobs(80)
    setJobs(list)
    setLoaded(true)
  }, [])

  const hasRunning = jobs.some((job) => job.status === 'running')

  // 轮询：展开或有任务在跑时快一点，完全空闲时慢一点。任务结束/中断后仍会
  // 保留最近历史，所以空闲时也不能停——否则一条刚失败的任务可能永远不出现。
  useEffect(() => {
    if (!isElectron()) return undefined
    let alive = true
    void load()
    const delay = expanded ? 900 : hasRunning ? 1200 : 4000
    const timer = setInterval(() => {
      if (alive) void load()
    }, delay)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [expanded, hasRunning, load])

  // Escape 收起浮层：它是"看一眼"的界面，不该挡住用户继续按键盘。
  useEffect(() => {
    if (!expanded) return undefined
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setExpanded(false)
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded, onClose])

  const collapse = () => {
    setExpanded(false)
    onClose?.()
  }

  const requestCancel = async (id: string) => {
    setBusyId(id)
    setHint('')
    try {
      const result = await cancelJob(id)
      // 成功只代表"请求已发出"；真正的终态由执行方确认后通过轮询出现。
      setHint(result.ok ? result.note ?? '取消请求已发出' : result.error ?? '取消失败')
      await load()
    } finally {
      setBusyId(null)
    }
  }

  if (!isElectron()) return null

  const running = jobs.filter((job) => job.status === 'running')
  const finished = jobs.filter((job) => job.status !== 'running')

  // 收起状态：没有任务就什么都不占；有任务时只露一个胶囊作为入口。
  if (!expanded) {
    if (!loaded || jobs.length === 0) return null
    return (
      <button
        type="button"
        data-testid="job-toggle"
        data-running={running.length}
        aria-label={running.length ? `任务面板：${running.length} 个进行中` : `任务面板：最近 ${jobs.length} 个任务`}
        title="打开任务面板（长操作的进度与结果）"
        onClick={() => setExpanded(true)}
        style={{
          position: 'fixed',
          right: 14,
          bottom: 'calc(var(--wg-status-h) + 10px)',
          zIndex: 67,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '4px 10px',
          borderRadius: 'var(--wg-radius-lg)',
          border: '1px solid var(--wg-border-strong)',
          background: 'var(--wg-bg-raised)',
          color: 'var(--wg-text)',
          boxShadow: 'var(--wg-shadow)',
          fontSize: 11.5,
          cursor: 'pointer',
        }}
      >
        <span style={{ display: 'inline-flex', color: running.length ? 'var(--wg-accent)' : 'var(--wg-text-muted)' }}>
          <IconTasks />
        </span>
        任务
        {running.length > 0 ? <span style={{ color: 'var(--wg-accent)' }}>{running.length} 进行中</span> : <span style={{ color: 'var(--wg-text-faint)' }}>最近 {jobs.length}</span>}
      </button>
    )
  }

  return (
    <section
      data-testid="job-panel"
      aria-label="任务：进度、取消与历史"
      style={{
        position: 'fixed',
        right: 14,
        bottom: 'calc(var(--wg-status-h) + 10px)',
        width: 'min(560px, 94vw)',
        maxHeight: 'min(70vh, 600px)',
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
          <IconTasks />
        </span>
        <span style={{ fontWeight: 600 }}>任务</span>
        <span style={{ color: 'var(--wg-text-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          进度 · 取消 · 历史
        </span>
        <div style={{ flex: 1 }} />
        <span style={{ color: 'var(--wg-text-faint)', fontSize: 11 }} data-testid="job-counts">
          {running.length ? `${running.length} 进行中` : ''}
        </span>
        <button className="iconbtn" title="刷新" aria-label="刷新任务列表" data-testid="job-refresh" onClick={() => void load()}>
          <IconRefresh />
        </button>
        <button className="iconbtn" title="关闭" aria-label="关闭任务面板" data-testid="job-close" onClick={collapse}>
          <IconClose />
        </button>
      </header>

      <div style={{ overflow: 'auto', padding: '10px 12px 12px', display: 'flex', flexDirection: 'column', gap: 12 }}>
        {loaded && jobs.length === 0 && (
          <div data-testid="job-empty" className="hint" style={{ lineHeight: 1.7 }}>
            还没有任务。建索引、批量重命名、大文件复制这类长操作开始后，会在这里显示进度与结果。
          </div>
        )}

        {running.length > 0 && (
          <section data-testid="job-section-running" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <span style={{ fontWeight: 600 }}>进行中</span>
              <span style={{ color: 'var(--wg-text-faint)', fontSize: 11 }}>{running.length} 个</span>
            </div>
            {running.map((job) => (
              <JobRow key={job.id} job={job} busyId={busyId} onCancel={(id) => void requestCancel(id)} />
            ))}
          </section>
        )}

        {finished.length > 0 && (
          <section data-testid="job-section-recent" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <span style={{ fontWeight: 600 }}>最近</span>
              <span style={{ color: 'var(--wg-text-faint)', fontSize: 11 }}>已完成 / 失败 / 取消 / 上次中断</span>
              <div style={{ flex: 1 }} />
              <span style={{ color: 'var(--wg-text-faint)', fontSize: 11 }}>{finished.length} 条</span>
            </div>
            {finished.map((job) => (
              <JobRow key={job.id} job={job} busyId={busyId} onCancel={(id) => void requestCancel(id)} />
            ))}
          </section>
        )}

        {hint && (
          <div data-testid="job-hint" style={{ color: 'var(--wg-text-muted)', fontSize: 10.5 }}>
            {hint}
          </div>
        )}

        <div style={{ color: 'var(--wg-text-faint)', fontSize: 10.5, lineHeight: 1.7, borderTop: '1px solid var(--wg-border)', paddingTop: 8 }}>
          取消是请求，不是强杀：执行方会在安全点停下，之后这条才变成「已取消」。
          <br />
          任务日志落盘在应用数据目录下的 <code style={{ fontFamily: 'var(--wg-font-mono)' }}>jobs/jobs.jsonl</code>；重启后上次没跑完的任务会如实标成「已中断」，不会假装还在跑。
        </div>
      </div>
    </section>
  )
}
