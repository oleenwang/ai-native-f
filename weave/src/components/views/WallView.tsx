/**
 * WallView —— 照片墙视图。
 *
 * 图片显示主进程生成的真实缩略图：色块渐变保留为占位，缩略图到达后在同一个
 * 108px 高的盒子里淡入（图片绝对定位，不参与布局，所以照片墙不会跳动）。
 * 视频与非图片仍然只有占位块和图标——缩略图服务只处理图片。
 *
 * 数据全部来自 props；组件不读 store。
 */

import { useMemo, useState } from 'react'
import {
  EmptyState,
  FileGlyph,
  Thumbnail,
  formatSize,
  isImageEntry,
  isVideoEntry,
  type EntryViewProps,
} from './IconView'
import type { FileEntry } from '../../core/types'

/**
 * 六种占位渐变，全部由 CSS 变量组合，避免任何字面色值。
 * 对应 mockup-2-views.html 的 .g1~.g6，深浅主题自动跟随 tokens。
 */
const WALL_GRADIENTS = [
  'linear-gradient(135deg, var(--wg-bg-active), var(--wg-bg-sunken))',
  'linear-gradient(135deg, var(--wg-accent-soft), var(--wg-bg-sunken))',
  'linear-gradient(135deg, var(--wg-bg-hover), var(--wg-bg-raised))',
  'linear-gradient(135deg, var(--wg-border-strong), var(--wg-bg-sunken))',
  'linear-gradient(135deg, var(--wg-accent-soft), var(--wg-bg-active))',
  'linear-gradient(135deg, var(--wg-bg-sunken), var(--wg-bg-hover))',
]

/** 按路径稳定地挑一个渐变，保证同一条目每次刷新颜色一致。 */
function gradientFor(path: string): string {
  let hash = 0
  for (let index = 0; index < path.length; index += 1) {
    hash = (hash * 31 + path.charCodeAt(index)) % 100000007
  }
  return WALL_GRADIENTS[hash % WALL_GRADIENTS.length]
}

/** 去掉扩展名的显示名，用作色块里的标签。 */
function baseNameOf(name: string): string {
  return name.replace(/\.[^.]+$/, '')
}

function isVisual(entry: FileEntry): boolean {
  return isImageEntry(entry) || isVideoEntry(entry)
}

/**
 * 照片墙视图。
 *
 * 缩略图由 IconView 的 <Thumbnail> 提供：进入视口才请求、模块级缓存复用，
 * 占位色块先画，缩略图到达后淡入。
 *
 * TODO：mockup 按拍摄时间排序；排序策略属于 FileList / store 的职责，本组件
 * 保持传入顺序，保证键盘上下选择与其它视图一致。
 * TODO(性能)：当前全量渲染所有图块，目录很大时应窗口化（缩略图请求已经按
 * 视口懒加载，所以全量渲染的代价主要在 DOM 节点数）。
 */
export default function WallView(props: EntryViewProps) {
  const { entries, selected, onSelect, onOpen, onContextMenu } = props
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const [hovered, setHovered] = useState<string | null>(null)

  if (entries.length === 0) {
    return <EmptyState title="（空目录）" hint="照片墙会用色块占位显示图片与视频" />
  }

  return (
    <div style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto' }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
          gap: 10,
          padding: 14,
          alignContent: 'start',
        }}
      >
        {entries.map((entry) => {
          const isSelected = selectedSet.has(entry.path)
          const isHovered = hovered === entry.path
          const visual = isVisual(entry)
          return (
            <div
              key={entry.path}
              data-file-path={entry.path}
              role="option"
              aria-selected={isSelected}
              title={entry.path}
              onMouseEnter={() => setHovered(entry.path)}
              onMouseLeave={() => setHovered((current) => (current === entry.path ? null : current))}
              onClick={(event) => onSelect(entry.path, event.ctrlKey || event.metaKey)}
              onDoubleClick={() => onOpen(entry.path)}
              onContextMenu={(event) => {
                if (!onContextMenu) return
                event.preventDefault()
                onContextMenu(entry.path, event.clientX, event.clientY)
              }}
              style={{
                borderRadius: 'var(--wg-radius-md)',
                overflow: 'hidden',
                border: `1px solid ${
                  isSelected
                    ? 'var(--wg-accent)'
                    : isHovered
                      ? 'var(--wg-border-strong)'
                      : 'var(--wg-border)'
                }`,
                boxShadow: isSelected ? '0 0 0 1px var(--wg-accent)' : 'none',
                background: 'var(--wg-bg-raised)',
                cursor: 'default',
                userSelect: 'none',
              }}
            >
              <Thumbnail
                entry={entry}
                maxSize={320}
                fit="cover"
                radius={0}
                style={{
                  width: '100%',
                  height: 108,
                  background: visual ? gradientFor(entry.path) : 'var(--wg-bg-sunken)',
                  color: visual ? 'var(--wg-text)' : 'var(--wg-text-faint)',
                  fontSize: 11,
                }}
                placeholder={
                  visual ? (
                    <span
                      style={{
                        maxWidth: '100%',
                        padding: '0 8px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        opacity: 0.9,
                      }}
                    >
                      {baseNameOf(entry.name)}
                    </span>
                  ) : (
                    <FileGlyph entry={entry} size={30} />
                  )
                }
              />
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 6,
                  padding: '6px 8px',
                  fontSize: 11,
                  color: 'var(--wg-text-muted)',
                }}
              >
                <span
                  style={{
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {entry.name}
                </span>
                <span
                  style={{
                    flexShrink: 0,
                    color: 'var(--wg-text-faint)',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {entry.type === 'directory' ? '' : formatSize(entry.size)}
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
