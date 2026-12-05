/**
 * Archive preview card.
 *
 * The listing comes from the ZIP central directory, so it is accurate without
 * inflating anything: names, uncompressed sizes and the directory bit are all
 * recorded there. Rows are capped (the backend returns at most 2000, this shows
 * the first 200) and the total is always the archive's real entry count, so a
 * 6000-file archive says "共 6,281 项" while listing a readable prefix.
 *
 * Containers we do not parse (7z, rar, …) keep the card and the open button and
 * explain that a plugin is needed.
 */

import { loadArchiveListing, type ArchiveListing } from '../../core/fs-bridge'
import { formatLabel } from './media-kinds'
import {
  ArchiveIcon,
  MetaRow,
  PreviewCard,
  formatBytes,
  formatCount,
  type PreviewState,
  usePreviewMeta,
} from './PreviewCard'

/** Rows rendered into the DOM; the backend count is shown separately. */
const MAX_VISIBLE_ROWS = 200
const MAX_VISIBLE_ROWS_COMPACT = 60

export default function ArchivePreview({ path, compact }: { path: string; compact: boolean }) {
  const { loading, data } = usePreviewMeta<ArchiveListing>(loadArchiveListing, path)
  const listing = data

  const state: PreviewState = loading ? 'loading' : listing?.ok ? 'ready' : 'degraded'
  const entries = listing?.entries ?? []
  const limit = compact ? MAX_VISIBLE_ROWS_COMPACT : MAX_VISIBLE_ROWS
  const visible = entries.slice(0, limit)
  const total = listing?.total ?? entries.length
  const hidden = Math.max(0, entries.length - visible.length)

  const format = formatLabel(listing?.format)
  const subtitleParts: string[] = []
  if (listing?.ok) subtitleParts.push(`共 ${formatCount(total)} 项`)
  if (listing?.totalSize !== undefined) subtitleParts.push(formatBytes(listing.totalSize))
  if (listing?.size !== undefined) subtitleParts.push(formatBytes(listing.size))
  if (listing?.encrypted) subtitleParts.push('含加密条目')

  return (
    <PreviewCard
      kind="archive"
      testId="preview-archive"
      icon={<ArchiveIcon />}
      title={format ? `${format} 压缩包` : '压缩包'}
      subtitle={subtitleParts.join(' · ') || undefined}
      path={path}
      state={state}
      compact={compact}
      reason={state === 'degraded' ? (listing?.error ?? '读不到这个压缩包的目录') : undefined}
      hint="压缩包可能不完整，或是需要插件的格式；解压工具通常仍能打开。"
    >
      {entries.length === 0 ? (
        <div style={{ fontSize: 11.5, color: 'var(--wg-text-faint)' }}>压缩包是空的。</div>
      ) : (
        <>
          <div
            data-testid="archive-table"
            style={{
              maxHeight: compact ? 150 : 300,
              overflow: 'auto',
              border: '1px solid var(--wg-border)',
              borderRadius: 'var(--wg-radius-sm)',
              background: 'var(--wg-bg-sunken)',
            }}
          >
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
              <thead>
                <tr>
                  <th
                    style={{
                      position: 'sticky',
                      top: 0,
                      zIndex: 1,
                      padding: '3px 8px',
                      textAlign: 'left',
                      fontWeight: 600,
                      color: 'var(--wg-text-muted)',
                      background: 'var(--wg-bg-raised)',
                      borderBottom: '1px solid var(--wg-border)',
                    }}
                  >
                    条目
                  </th>
                  <th
                    style={{
                      position: 'sticky',
                      top: 0,
                      zIndex: 1,
                      width: 72,
                      padding: '3px 8px',
                      textAlign: 'right',
                      fontWeight: 600,
                      color: 'var(--wg-text-muted)',
                      background: 'var(--wg-bg-raised)',
                      borderBottom: '1px solid var(--wg-border)',
                    }}
                  >
                    大小
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map((entry, index) => (
                  <tr
                    key={`${index}:${entry.name}`}
                    data-testid="archive-entry"
                    data-entry-dir={entry.dir ? 'true' : 'false'}
                  >
                    <td
                      style={{
                        padding: '2px 8px',
                        color: entry.dir ? 'var(--wg-text-faint)' : 'var(--wg-text)',
                        fontFamily: 'var(--wg-font-mono)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        maxWidth: 0,
                      }}
                      title={entry.name}
                    >
                      {entry.name}
                    </td>
                    <td
                      style={{
                        padding: '2px 8px',
                        textAlign: 'right',
                        color: 'var(--wg-text-faint)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {entry.dir ? '—' : formatBytes(entry.size)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <MetaRow
              label="条目"
              value={`${formatCount(total)} 项`}
              testId="archive-total"
            />
            <MetaRow
              label="解压后"
              value={formatBytes(listing?.totalSize)}
              testId="archive-total-size"
            />
          </div>

          {(hidden > 0 || listing?.truncated) && (
            <div data-testid="archive-truncated" style={{ fontSize: 10.5, color: 'var(--wg-text-faint)' }}>
              只列出前 {formatCount(visible.length)} 项
              {hidden > 0 ? `，还有 ${formatCount(hidden)} 项未显示` : ''}
              {listing?.truncated && hidden === 0 ? '（目录过大，已截断）' : ''}
            </div>
          )}
        </>
      )}
    </PreviewCard>
  )
}
