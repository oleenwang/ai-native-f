/**
 * Video preview card.
 *
 * 视频是唯一一个**在页面内播放**的预览：`<video>` 直接指向 `weave-file://` 协议
 * 地址（P2-2）。协议处理器支持 `Range: bytes=…`，所以拖动进度条时 Chromium 只
 * 请求需要的那一段（206），而不是把整段视频重下一遍。
 *
 * 为什么这不算破坏"预览不把本地文件塞进页面"：
 *   1. 给的从来不是 `file://` 路径，而是 Weave 自己的特权协议；每次请求都会在
 *      主进程重过一遍 allowlist（`fsService.resolveSafe`），能浏览到哪里才播到哪里。
 *   2. 卡片里的元信息（时长 / 画面 / 容器）仍然来自主进程的容器头解析，不是猜的。
 *      `moov` / EBML 索引缺失时如实降级为"读不到"，那时**不会**挂播放器 —— 挂上去
 *      只会得到一个永远转圈的黑框。
 *
 * 播放器用 `preload="metadata"`：悬停时只取头部那一小段，用户不点播放就不下载
 * 整段视频。
 */

import { loadVideoInfo, weaveFileUrl, type VideoInfo } from '../../core/fs-bridge'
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
      note="播放与拖动都走 weave-file:// 流式读取：只取需要的片段，不把整段视频重下。"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {/* 只有容器头可读时才挂播放器：索引坏掉的文件挂上去只会永远转圈。 */}
        {state === 'ready' && (
          <video
            data-testid="video-player"
            data-source-protocol="weave-file"
            src={weaveFileUrl(path)}
            controls
            preload="metadata"
            playsInline
            style={{
              width: '100%',
              maxHeight: compact ? 180 : 320,
              display: 'block',
              borderRadius: 'var(--wg-radius-sm)',
              background: 'var(--wg-bg-sunken)',
            }}
          />
        )}
        <MetaRow label="时长" value={formatDuration(duration)} testId="video-duration" />
        <MetaRow label="画面" value={dimensions} testId="video-dimensions" />
        <MetaRow label="容器" value={format || '—'} testId="video-format" />
      </div>
    </PreviewCard>
  )
}
