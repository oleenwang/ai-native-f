/**
 * Dispatch for the non-image previewers.
 *
 * Kept as one component so `FilePreview` stays a single switch: it decides the
 * kind from the file name and this file owns the mapping from kind to renderer.
 */

import ArchivePreview from './ArchivePreview'
import OfficePreview from './OfficePreview'
import PdfPreview from './PdfPreview'
import VideoPreview from './VideoPreview'
import type { MediaKind } from './media-kinds'

export default function MediaPreview({
  kind,
  path,
  compact,
}: {
  kind: MediaKind
  path: string
  compact: boolean
}) {
  if (kind === 'pdf') return <PdfPreview path={path} compact={compact} />
  if (kind === 'office') return <OfficePreview path={path} compact={compact} />
  if (kind === 'archive') return <ArchivePreview path={path} compact={compact} />
  return <VideoPreview path={path} compact={compact} />
}
