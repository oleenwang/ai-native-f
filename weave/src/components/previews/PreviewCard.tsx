/**
 * Shared chrome for the non-image preview cards (PDF, archive, video).
 *
 * The three previewers differ only in their metadata, so the frame lives here:
 * a format header, a body, one "open in the system application" button and a
 * degraded state that explains itself.
 *
 * Two design decisions worth stating:
 *
 *   1. Nothing here ever produces a local URL for the page to load. No `src`,
 *      no `file://`. The only way to open a file in another application is the
 *      button, which asks the main process to hand it to the OS. The one
 *      exception is the video card (P2-2): it plays through Weave's own
 *      `weave-file://` protocol so that seeking fetches byte ranges instead of
 *      re-downloading the file. That protocol re-checks the browse allowlist on
 *      every request, and a `file://` URL still never appears.
 *   2. A failed parse is not a blank pane. The card keeps the header (format and
 *      size from `stat`), shows the reason, and keeps the open button — the file
 *      may well open fine in its own application even when our reader cannot
 *      measure it.
 *
 * Styling is inline on purpose: `app.css` belongs to the shell, and these
 * components are new, so they carry their own rules and only reference the
 * `--wg-*` design tokens.
 */

import { useEffect, useState, type ReactNode } from 'react'
import { openInSystemApp } from '../../core/fs-bridge'

/* ---------------------------------------------------------------------------
 * Formatters
 * ------------------------------------------------------------------------- */

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** `00:05`, `03:30`, `1:02:03` — the shape a media player shows. */
export function formatDuration(durationMs?: number | null): string {
  if (durationMs === undefined || durationMs === null || !Number.isFinite(durationMs)) return '—'
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000))
  const seconds = totalSeconds % 60
  const minutes = Math.floor(totalSeconds / 60) % 60
  const hours = Math.floor(totalSeconds / 3600)
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

/** `1,234` — thousands separators make a 6k-entry archive readable. */
export function formatCount(value?: number | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—'
  return value.toLocaleString('zh-CN')
}

/* ---------------------------------------------------------------------------
 * Loading hook
 *
 * Each previewer asks for exactly one kind of metadata, so the fetch pattern is
 * identical: start loading, settle to a value, and drop the answer if the path
 * changed while it was in flight (hovering down a list must not show the previous
 * file's page count).
 * ------------------------------------------------------------------------- */

export interface MetaState<T> {
  loading: boolean
  data?: T
}

export function usePreviewMeta<T>(
  load: (path: string) => Promise<T>,
  path: string,
): MetaState<T> {
  const [state, setState] = useState<MetaState<T>>({ loading: true })

  useEffect(() => {
    let cancelled = false
    setState({ loading: true })
    void load(path)
      .catch((error: unknown) => ({
        ok: false,
        reason: 'threw',
        error: error instanceof Error ? error.message : String(error),
      }) as T)
      .then((data) => {
        if (!cancelled) setState({ loading: false, data })
      })
    return () => {
      cancelled = true
    }
  }, [load, path])

  return state
}

/* ---------------------------------------------------------------------------
 * Icons (inline SVG, no icon font and no remote asset)
 * ------------------------------------------------------------------------- */

const iconProps = {
  width: 16,
  height: 16,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.4,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
}

export function PdfIcon() {
  return (
    <svg {...iconProps}>
      <path d="M3.5 1.5h6l3 3v10h-9z" />
      <path d="M9.5 1.5v3h3" />
      <path d="M6 9.5h4M6 11.5h4" />
    </svg>
  )
}

export function ArchiveIcon() {
  return (
    <svg {...iconProps}>
      <path d="M2 5.5h12v8H2z" />
      <path d="M1.5 3h13v2.5h-13z" />
      <path d="M6.5 8.5h3" />
    </svg>
  )
}

export function VideoIcon() {
  return (
    <svg {...iconProps}>
      <rect x="1.5" y="3.5" width="13" height="9" rx="1.5" />
      <path d="M6.5 6.2l3.5 1.8-3.5 1.8z" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** A document with a paragraph fold — used for Word docs. */
export function WordIcon() {
  return (
    <svg {...iconProps}>
      <path d="M3.5 1.5h6l3 3v10h-9z" />
      <path d="M9.5 1.5v3h3" />
      <path d="M5.5 8h5M5.5 10h5M5.5 12h3" />
    </svg>
  )
}

/** A sheet with a grid — used for Excel workbooks. */
export function SheetIcon() {
  return (
    <svg {...iconProps}>
      <rect x="2" y="2.5" width="12" height="11" rx="1" />
      <path d="M2 6h12M2 9.3h12M6.7 2.5v11M10.3 2.5v11" />
    </svg>
  )
}

/** Generic Office file — used when the format is recognised but not read. */
export function OfficeFileIcon() {
  return (
    <svg {...iconProps}>
      <path d="M3.5 1.5h6l3 3v10h-9z" />
      <path d="M9.5 1.5v3h3" />
      <rect x="5.5" y="7.5" width="5" height="4.5" rx="0.6" />
    </svg>
  )
}

function ExternalIcon() {
  return (
    <svg {...iconProps} width={12} height={12}>
      <path d="M6 3.5H3.5v9h9V10" />
      <path d="M9 2.5h4.5V7" />
      <path d="M13.5 2.5L7.5 8.5" />
    </svg>
  )
}

/* ---------------------------------------------------------------------------
 * Card
 * ------------------------------------------------------------------------- */

export type PreviewState = 'loading' | 'ready' | 'degraded'

export interface PreviewCardProps {
  kind: 'pdf' | 'archive' | 'video' | 'office'
  /** Filled by each previewer: the container label and its format/size line. */
  title: string
  subtitle?: string
  icon: ReactNode
  /** Absolute path — used only for the system-open button, never as a source. */
  path: string
  state: PreviewState
  /** Shown when the parse failed: what went wrong, in the user's language. */
  reason?: string
  /** The extra sentence under `reason`: what still works. */
  hint?: string
  compact: boolean
  testId: string
  /**
   * Footer line. Defaults to the "not loaded in the page" rule; the video card
   * overrides it because it *does* stream through `weave-file://` (P2-2).
   */
  note?: string
  children?: ReactNode
}

export function PreviewCard({
  kind,
  title,
  subtitle,
  icon,
  path,
  state,
  reason,
  hint,
  compact,
  testId,
  note,
  children,
}: PreviewCardProps) {
  return (
    <div
      data-testid={testId}
      data-preview-kind={kind}
      data-preview-state={state}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? 6 : 10,
        padding: '2px 0 4px',
        minWidth: 0,
        fontSize: 12,
        color: 'var(--wg-text)',
        fontFamily: 'var(--wg-font-sans)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 26,
            height: 26,
            flexShrink: 0,
            borderRadius: 'var(--wg-radius-sm)',
            background: 'var(--wg-bg-sunken)',
            border: '1px solid var(--wg-border)',
            color: 'var(--wg-accent)',
          }}
        >
          {icon}
        </span>
        <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--wg-text)' }}>{title}</span>
          {subtitle && (
            <span style={{ fontSize: 11, color: 'var(--wg-text-faint)' }}>{subtitle}</span>
          )}
        </span>
      </div>

      {state === 'loading' && (
        <div style={{ fontSize: 11.5, color: 'var(--wg-text-faint)' }}>正在读取元信息…</div>
      )}

      {state === 'degraded' && (
        <div
          data-testid={`${testId}-reason`}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
            padding: '6px 8px',
            borderRadius: 'var(--wg-radius-sm)',
            background: 'var(--wg-bg-sunken)',
            border: '1px solid var(--wg-border)',
            fontSize: 11.5,
            lineHeight: 1.6,
            color: 'var(--wg-text-muted)',
          }}
        >
          <span style={{ color: 'var(--wg-warn)' }}>{reason ?? '读不到这个文件的预览信息'}</span>
          {hint && <span style={{ color: 'var(--wg-text-faint)' }}>{hint}</span>}
        </div>
      )}

      {state === 'ready' && children}

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <OpenButton path={path} testId={`${testId}-open`} />
      </div>

      <div style={{ fontSize: 10.5, lineHeight: 1.6, color: 'var(--wg-text-faint)' }}>
        {note ?? '本地文件不会在页面内加载，只交给系统默认应用打开。'}
      </div>
    </div>
  )
}

/**
 * "Open in the system application".
 *
 * `openInSystemApp` re-validates the path against the browse roots in the main
 * process, so this button is not a way to reach arbitrary files. It reports its
 * own result inline instead of a toast, because the caller may be a hover card
 * that disappears at any moment.
 */
function OpenButton({ path, testId }: { path: string; testId: string }) {
  const [status, setStatus] = useState<{ busy: boolean; message?: string; ok?: boolean }>({ busy: false })

  const open = async () => {
    if (status.busy) return
    setStatus({ busy: true })
    const result = await openInSystemApp(path)
    setStatus({
      busy: false,
      ok: result.ok,
      message: result.ok ? (result.message ?? '已交给系统应用') : (result.error ?? '无法打开'),
    })
  }

  return (
    <>
      <button
        type="button"
        data-testid={testId}
        onClick={() => void open()}
        disabled={status.busy}
        title="用系统默认应用打开；页面不会读取或渲染本地文件"
        style={{
          // The hover card that mounts the preview has `pointer-events: none`;
          // the button opts back in so it stays clickable where it is reachable.
          pointerEvents: 'auto',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          padding: '3px 9px',
          fontSize: 11.5,
          lineHeight: 1.5,
          color: 'var(--wg-accent-text)',
          background: status.busy ? 'var(--wg-bg-active)' : 'var(--wg-accent)',
          border: '1px solid var(--wg-accent)',
          borderRadius: 'var(--wg-radius-sm)',
          cursor: status.busy ? 'default' : 'pointer',
          fontFamily: 'var(--wg-font-sans)',
        }}
      >
        <ExternalIcon />
        在系统应用中打开
      </button>
      {status.message && (
        <span
          data-testid={`${testId}-status`}
          style={{
            fontSize: 10.5,
            color: status.ok ? 'var(--wg-text-faint)' : 'var(--wg-danger)',
          }}
        >
          {status.message}
        </span>
      )}
    </>
  )
}

/* ---------------------------------------------------------------------------
 * Metadata rows
 * ------------------------------------------------------------------------- */

/** One label/value line. `testId` lets the acceptance suite read a real value. */
export function MetaRow({
  label,
  value,
  testId,
  mono = false,
}: {
  label: string
  value: ReactNode
  testId?: string
  mono?: boolean
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
      <span style={{ flexShrink: 0, minWidth: 44, fontSize: 11, color: 'var(--wg-text-faint)' }}>
        {label}
      </span>
      <span
        data-testid={testId}
        style={{
          minWidth: 0,
          fontSize: 11.5,
          color: 'var(--wg-text)',
          fontFamily: mono ? 'var(--wg-font-mono)' : 'var(--wg-font-sans)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
        title={typeof value === 'string' ? value : undefined}
      >
        {value}
      </span>
    </div>
  )
}
