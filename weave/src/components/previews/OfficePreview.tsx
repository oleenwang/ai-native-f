/**
 * Office preview dispatch.
 *
 * `.docx` and `.xlsx` are ZIP + XML and get a real content card (headings and
 * paragraphs / sheet tabs and a table) built from the main process's parse.
 * The rest of the Office family — `.pptx`, and the legacy binary `.doc` / `.xls`
 * — are not read by this version, so they keep the same card frame with an
 * honest explanation and the "open in the system application" button.
 *
 * Nothing here receives bytes or a local URL: the main process returns text and
 * metadata only.
 */

import DocxPreview from './DocxPreview'
import XlsxPreview from './XlsxPreview'
import { officeFormatLabel, officeRenderKind } from './media-kinds'
import { OfficeFileIcon, PreviewCard } from './PreviewCard'

export default function OfficePreview({ path, compact }: { path: string; compact: boolean }) {
  const kind = officeRenderKind(path)
  if (kind === 'docx') return <DocxPreview path={path} compact={compact} />
  if (kind === 'xlsx') return <XlsxPreview path={path} compact={compact} />

  const format = officeFormatLabel(path)
  return (
    <PreviewCard
      kind="office"
      testId="preview-office"
      icon={<OfficeFileIcon />}
      title={`${format} 文档`}
      subtitle="本版不读取这种格式"
      path={path}
      state="degraded"
      compact={compact}
      reason={`${format} 暂不支持预览：本版内置只读 .docx / .xlsx`}
      hint="演示文稿与旧版二进制 Office 格式留到后续；系统应用通常可以直接打开。"
    />
  )
}
