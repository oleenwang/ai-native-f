/**
 * Excel workbook preview card.
 *
 * Sheets come back as already-parsed tables (200 rows x 40 columns at most, with
 * shared strings resolved by the main process), so this component only switches
 * between them and renders a table. The sheet tabs keep the workbook's own order
 * and names — "Sheet1" is a name a person typed, not something to translate.
 *
 * Rows are capped in the main process; `truncated` and `totalRows` are carried up
 * so the card can say exactly how much of the sheet is not shown.
 */

import { useEffect, useState } from 'react'
import { loadOfficeInfo, type OfficeInfo } from '../../core/fs-bridge'
import {
  MetaRow,
  PreviewCard,
  SheetIcon,
  formatBytes,
  formatCount,
  type PreviewState,
  usePreviewMeta,
} from './PreviewCard'

const MAX_VISIBLE_ROWS = 200
const MAX_COLUMNS = 40

export default function XlsxPreview({ path, compact }: { path: string; compact: boolean }) {
  const { loading, data } = usePreviewMeta<OfficeInfo>(loadOfficeInfo, path)
  const info = data
  const sheets = info?.sheets ?? []
  const [activeIndex, setActiveIndex] = useState(0)

  // A different workbook means the previous selection is meaningless.
  useEffect(() => {
    setActiveIndex(0)
  }, [info])

  const state: PreviewState = loading ? 'loading' : info?.ok ? 'ready' : 'degraded'
  const active = sheets[Math.min(activeIndex, sheets.length - 1)]
  const rows = active?.rows ?? []
  const visibleRows = rows.slice(0, MAX_VISIBLE_ROWS)
  const columnCount = visibleRows.reduce((max, row) => Math.max(max, row.length), 0)

  const subtitleParts: string[] = []
  if (info?.ok) {
    subtitleParts.push(`${formatCount(info.sheetCount ?? sheets.length)} 个工作表`)
    if (rows.length > 0) subtitleParts.push(`${formatCount(rows.length)} 行 × ${columnCount} 列`)
  }
  if (info?.size !== undefined) subtitleParts.push(formatBytes(info.size))

  const hiddenRows =
    active?.truncated && typeof active.totalRows === 'number'
      ? Math.max(0, active.totalRows - visibleRows.length)
      : 0

  return (
    <PreviewCard
      kind="office"
      testId="preview-xlsx"
      icon={<SheetIcon />}
      title="Excel 工作簿"
      subtitle={subtitleParts.join(' · ') || undefined}
      path={path}
      state={state}
      compact={compact}
      reason={state === 'degraded' ? (info?.error ?? '读不到这个 Excel 工作簿的内容') : undefined}
      hint="工作簿可能已损坏，或是旧版 .xls 换了扩展名；系统 Excel 通常仍能打开。"
    >
      {sheets.length === 0 ? (
        <div data-testid="xlsx-empty" style={{ fontSize: 11.5, color: 'var(--wg-text-faint)' }}>
          工作簿里没有工作表。
        </div>
      ) : (
        <>
          <div
            data-testid="xlsx-tabs"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 4,
              paddingBottom: 2,
              borderBottom: '1px solid var(--wg-border)',
            }}
          >
            {sheets.map((sheet, index) => {
              const isActive = sheet === active
              return (
                <button
                  key={`${index}:${sheet.name}`}
                  type="button"
                  data-testid="xlsx-tab"
                  data-sheet-name={sheet.name}
                  data-active={isActive ? 'true' : 'false'}
                  onClick={() => setActiveIndex(index)}
                  style={{
                    pointerEvents: 'auto',
                    padding: '3px 9px',
                    maxWidth: 140,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontSize: 11.5,
                    fontFamily: 'var(--wg-font-sans)',
                    color: isActive ? 'var(--wg-accent-text)' : 'var(--wg-text-muted)',
                    background: isActive ? 'var(--wg-accent)' : 'var(--wg-bg-sunken)',
                    border: `1px solid ${isActive ? 'var(--wg-accent)' : 'var(--wg-border)'}`,
                    borderRadius: 'var(--wg-radius-sm)',
                    cursor: 'pointer',
                  }}
                  title={sheet.name}
                >
                  {sheet.name}
                </button>
              )
            })}
          </div>

          {active?.error ? (
            <div data-testid="xlsx-sheet-error" style={{ fontSize: 11, color: 'var(--wg-warn)' }}>
              {active.error}
            </div>
          ) : (
            <div
              style={{
                maxHeight: compact ? 150 : 320,
                overflow: 'auto',
                border: '1px solid var(--wg-border)',
                borderRadius: 'var(--wg-radius-sm)',
                background: 'var(--wg-bg-sunken)',
              }}
            >
              <table
                data-testid="xlsx-table"
                style={{ borderCollapse: 'collapse', fontSize: 11, minWidth: '100%' }}
              >
                <tbody>
                  {visibleRows.map((row, rowIndex) => (
                    <tr key={rowIndex} data-testid="xlsx-row">
                      {row.map((value, columnIndex) => (
                        <td
                          key={columnIndex}
                          data-testid="xlsx-cell"
                          style={{
                            padding: '2px 8px',
                            borderRight: '1px solid var(--wg-border)',
                            borderBottom: '1px solid var(--wg-border)',
                            color: 'var(--wg-text)',
                            fontFamily: 'var(--wg-font-mono)',
                            whiteSpace: 'nowrap',
                            maxWidth: 220,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                          title={value.length > 40 ? value : undefined}
                        >
                          {value}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <MetaRow
              label="工作表"
              value={`${formatCount(info?.sheetCount ?? sheets.length)} 个`}
              testId="xlsx-sheet-count"
            />
            <MetaRow
              label="当前表"
              value={
                active
                  ? `${active.name} · ${formatCount(visibleRows.length)} 行${active.truncated ? '（已截断）' : ''}`
                  : '—'
              }
              testId="xlsx-active-sheet"
            />
            {(info?.sheetsTruncated || info?.sharedStringsTruncated) && (
              <MetaRow
                label="提示"
                value={info.sheetsTruncated ? '工作表过多，只显示前 12 个' : '共享字符串表过大，部分单元格留空'}
                testId="xlsx-notes"
              />
            )}
          </div>

          {active?.truncated && (
            <div data-testid="xlsx-truncated" style={{ fontSize: 10.5, color: 'var(--wg-text-faint)' }}>
              {hiddenRows > 0
                ? `只显示前 ${formatCount(visibleRows.length)} 行，还有 ${formatCount(hiddenRows)} 行未显示`
                : active.columnsTruncated
                  ? `只显示前 ${MAX_COLUMNS} 列`
                  : `只显示前 ${formatCount(visibleRows.length)} 行（表格过大，未统计总行数）`}
            </div>
          )}
        </>
      )}
    </PreviewCard>
  )
}
