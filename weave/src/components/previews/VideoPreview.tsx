/**
 * Video preview card.
 *
 * A `<video>` element would need a local source, which the CSP forbids and which
 * would mean handing the renderer a `file://` URL — the exact thing this design
 * avoids. Instead the card reports what the container header says (duration,
 * frame size, container) and opens the file in the system player.
 *
 * When the header does not carry an index (a fake or truncated file, or a
 * recording whose `moov` is still being written) the answer is "cannot measure",
 * never a guessed 0:00.
 */

import { loadVideoInfo, type VideoInfo } from '../../core/fs-bridge'
import { formatLabel } from './media-kinds'
import {
  MetaRow,
  PreviewCard,
  VideoIcon,
  formatBytes,
  formatDuration,
  type PreviewState,
  usePreviewMeta,
} from './PreviewCard'

export default function VideoPreview({ path, compact }: { path: string; compact: boolean }) {
  const { loading, data } = usePreviewMeta<VideoInfo>(loadVideoInfo, path)
  const info = data

  const state: PreviewState = loading ? 'loading' : info?.ok ? 'ready' : 'degraded'
  const format = formatLabel(info?.format)
  const duration = info?.durationMs ?? null
  const width = info?.width ?? null
  const height = info?.height ?? null

  const subtitleParts: string[] = []
  if (info?.ok) subtitleParts.push(formatDuration(duration))
  if (width && height) subtitleParts.push(`${width} × ${height}`)
  if (info?.size !== undefined) subtitleParts.push(formatBytes(info.size))

  const dimensions = width && height ? `${width} × ${height}` : '—'

  return (
    <PreviewCard
      kind="video"
      testId="preview-video"
      icon={<VideoIcon />}
      title={format ? `${format} 视频` : '视频'}
      subtitle={subtitleParts.join(' · ') || undefined}
      path={path}
      state={state}
      compact={compact}
      reason={state === 'degraded' ? (info?.error ?? '读不到这个视频的时长与画面尺寸') : undefined}
      hint="视频可能不完整，或是需要插件的容器；系统播放器通常仍能打开。"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <MetaRow label="时长" value={formatDuration(duration)} testId="video-duration" />
        <MetaRow label="画面" value={dimensions} testId="video-dimensions" />
        <MetaRow label="容器" value={format || '—'} testId="video-format" />
      </div>
    </PreviewCard>
  )
}
