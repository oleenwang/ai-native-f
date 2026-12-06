/**
 * Word document preview card.
 *
 * A `.docx` is a ZIP of XML, so the main process can hand back real content —
 * headings and paragraphs — instead of just a page count. The card renders the
 * readable prefix the backend returned (up to 500 paragraphs) and says so when
 * the document continues past it.
 *
 * Ordering comes from `blocks` (heading/paragraph interleaved), which the
 * backend keeps alongside the flat `paragraphs` / `headings` lists.
 */

import { loadOfficeInfo, type OfficeInfo } from '../../core/fs-bridge'
import {
  MetaRow,
  PreviewCard,
  WordIcon,
  formatBytes,
  formatCount,
  type PreviewState,
  usePreviewMeta,
} from './PreviewCard'

/** Heading sizes by level; the body is 12px. */
function headingSize(level: number): number {
  if (level <= 1) return 15
  if (level === 2) return 13.5
  if (level === 3) return 12.5
  return 12
}

export default function DocxPreview({ path, compact }: { path: string; compact: boolean }) {
  const { loading, data } = usePreviewMeta<OfficeInfo>(loadOfficeInfo, path)
  const info = data

  const state: PreviewState = loading ? 'loading' : info?.ok ? 'ready' : 'degraded'
  const blocks = info?.blocks ?? []
  const paragraphs = info?.paragraphs ?? []
  const headings = info?.headings ?? []
  const charCount = info?.charCount ?? 0
  const wordCount = info?.wordCount ?? 0

  const subtitleParts: string[] = []
  if (info?.ok) {
    subtitleParts.push(`${formatCount(charCount)} 字`)
    subtitleParts.push(`${formatCount(paragraphs.length)} 段`)
  }
  if (info?.size !== undefined) subtitleParts.push(formatBytes(info.size))

  return (
    <PreviewCard
      kind="office"
      testId="preview-docx"
      icon={<WordIcon />}
      title="Word 文档"
      subtitle={subtitleParts.join(' · ') || undefined}
      path={path}
      state={state}
      compact={compact}
      reason={state === 'degraded' ? (info?.error ?? '读不到这个 Word 文档的内容') : undefined}
      hint="文档可能已损坏，或是旧版 .doc 换了扩展名；系统 Word 通常仍能打开。"
    >
      {blocks.length === 0 ? (
        <div data-testid="docx-empty" style={{ fontSize: 11.5, color: 'var(--wg-text-faint)' }}>
          文档是空的（没有正文段落）。
        </div>
      ) : (
        <div
          data-testid="docx-body"
          style={{
            maxHeight: compact ? 150 : 320,
            overflow: 'auto',
            padding: '8px 10px',
            border: '1px solid var(--wg-border)',
            borderRadius: 'var(--wg-radius-sm)',
            background: 'var(--wg-bg-sunken)',
            lineHeight: 1.75,
          }}
        >
          {blocks.map((block, index) =>
            block.type === 'heading' ? (
              <div
                key={`h${index}`}
                data-testid="docx-heading"
                data-heading-level={block.level ?? 1}
                style={{
                  margin: index === 0 ? '0 0 4px' : '10px 0 4px',
                  fontSize: headingSize(block.level ?? 1),
                  fontWeight: 600,
                  color: 'var(--wg-text)',
                }}
              >
                {block.text}
              </div>
            ) : (
              <p
                key={`p${index}`}
                data-testid="docx-paragraph"
                style={{
                  margin: '0 0 6px',
                  fontSize: 12,
                  color: 'var(--wg-text-muted)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {block.text}
              </p>
            ),
          )}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <MetaRow label="字数" value={`${formatCount(charCount)} 字`} testId="docx-char-count" />
        <MetaRow label="词数" value={formatCount(wordCount)} testId="docx-word-count" />
        <MetaRow label="段落" value={`${formatCount(paragraphs.length)} 段`} testId="docx-paragraph-count" />
        <MetaRow
          label="标题"
          value={headings.length > 0 ? `${formatCount(headings.length)} 个` : '—'}
          testId="docx-heading-count"
        />
        {info?.title && <MetaRow label="文档标题" value={info.title} testId="docx-title" />}
      </div>

      {info?.ok && info?.truncated && (
        <div data-testid="docx-truncated" style={{ fontSize: 10.5, color: 'var(--wg-text-faint)' }}>
          内容较长，只显示前 {formatCount(paragraphs.length)} 段（单段最多 2000 字）。
        </div>
      )}
    </PreviewCard>
  )
}
