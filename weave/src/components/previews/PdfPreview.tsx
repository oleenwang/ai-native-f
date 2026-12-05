/**
 * PDF preview card.
 *
 * A real PDF viewer in the renderer would mean either shipping a PDF engine or
 * pointing an `<iframe>` at `file://`. The second is blocked by the document CSP
 * and would hand the page a local path, so this card shows what can be read
 * cheaply and safely — page count, title, author, size — and offers the system
 * reader for the document itself.
 */

import { loadPdfInfo, type PdfInfo } from '../../core/fs-bridge'
import {
  MetaRow,
  PdfIcon,
  PreviewCard,
  formatBytes,
  type PreviewState,
  usePreviewMeta,
} from './PreviewCard'

export default function PdfPreview({
  path,
  compact,
}: {
  path: string
  compact: boolean
}) {
  const { loading, data } = usePreviewMeta<PdfInfo>(loadPdfInfo, path)
  const info = data

  const state: PreviewState = loading ? 'loading' : info?.ok ? 'ready' : 'degraded'
  const size = info?.size
  const pageCount = info?.pageCount ?? null

  const subtitleParts: string[] = []
  if (info?.ok && pageCount !== null) subtitleParts.push(`${pageCount} 页`)
  if (size !== undefined) subtitleParts.push(formatBytes(size))
  if (info?.encrypted) subtitleParts.push('已加密')

  return (
    <PreviewCard
      kind="pdf"
      testId="preview-pdf"
      icon={<PdfIcon />}
      title="PDF 文档"
      subtitle={subtitleParts.join(' · ') || undefined}
      path={path}
      state={state}
      compact={compact}
      reason={state === 'degraded' ? (info?.error ?? '读不到这个 PDF 的元信息') : undefined}
      hint="PDF 可能已加密或损坏；系统阅读器通常仍能打开。"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <MetaRow label="页数" value={pageCount !== null ? `${pageCount} 页` : '—'} testId="pdf-pagecount" />
        {info?.title && <MetaRow label="标题" value={info.title} testId="pdf-title" />}
        {info?.author && <MetaRow label="作者" value={info.author} testId="pdf-author" />}
      </div>
    </PreviewCard>
  )
}
