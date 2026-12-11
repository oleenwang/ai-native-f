/**
 * 图标。
 *
 * 为什么要有这个文件：界面里曾经**一半图标是 SVG、一半是文字字符**——
 * `⌘` `☀` `⫽` `✕` `▾` `⇱` `⑂`。文字字符的问题不是"丑"，是**它们不是图标**：
 *
 *   - 粗细各不相同（`⌘` 是全角 CJK 符号，`☀` 是表情符号，`✕` 是数学符号）
 *   - 基线乱：有的居中、有的偏上、有的占两倍宽
 *   - 系统换字体时形状会变
 *   - 无法调 stroke，没法在高分屏上保持一致的视觉重量
 *
 * 结果是顶栏看起来像九十年代的开发工具。Windows 11 的 Segoe Fluent Icons
 * 之所以干净，就是因为它只有一个描边语言。
 *
 * 这个文件统一成一套：
 *   - 16×16 viewBox（界面里的图标一律 16px，需要小的用 CSS 缩）
 *   - stroke 1.4（比 1.2 在小尺寸下更清楚，比 1.5 更精致）
 *   - round cap / round join
 *   - `currentColor`，颜色永远由文字色决定
 *   - 只用线条，不用填充 —— 填充图标和线条图标混排会显得脏
 *
 * 加新图标时请保持这个语言：不要 `fill`，不要非 16 的 viewBox。
 */

import type { ReactNode } from 'react'

interface IconProps {
  /** 像素尺寸，默认 16。 */
  size?: number
  className?: string
  /** 需要给读屏的场合才传；纯装饰图标不要传。 */
  label?: string
}

/** 所有图标的统一外壳。 */
function Icon({ size = 16, className, label, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={label ? undefined : true}
      role={label ? 'img' : undefined}
      aria-label={label}
      focusable="false"
    >
      {children}
    </svg>
  )
}

// ---- 通用 ----------------------------------------------------------------

export const XIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Icon>
)

export const CheckIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.5 8.5l3 3 6-7" />
  </Icon>
)

export const PlusIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 3.5v9M3.5 8h9" />
  </Icon>
)

export const MinusIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.5 8h9" />
  </Icon>
)

export const ChevronDownIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 6.5L8 10.5l4-4" />
  </Icon>
)

export const ChevronRightIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6.5 4L10.5 8l-4 4" />
  </Icon>
)

export const ChevronLeftIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9.5 4L5.5 8l4 4" />
  </Icon>
)

export const ArrowLeftIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12.5 8h-9M7 4l-4 4 4 4" />
  </Icon>
)

export const ArrowRightIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.5 8h9M9 4l4 4-4 4" />
  </Icon>
)

export const ArrowUpIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 12.5v-9M4 7l4-4 4 4" />
  </Icon>
)

export const RefreshIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13 8a5 5 0 01-8.8 3.2M3 8a5 5 0 018.8-3.2" />
    <path d="M11.8 2.8v2.4H9.4M4.2 13.2v-2.4h2.4" />
  </Icon>
)

export const SearchIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="7" cy="7" r="4.2" />
    <path d="M10.2 10.2l3 3" />
  </Icon>
)

export const MoreIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 8h.01M8 8h.01M12 8h.01" strokeWidth={2} />
  </Icon>
)

export const InfoIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="5.8" />
    <path d="M8 7.2v4M8 4.9h.01" />
  </Icon>
)

export const FilterIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 4h11M5 8h6M6.8 12h2.4" />
  </Icon>
)

export const SettingsIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v1.4M8 12.8v1.4M2.4 8h1.4M12.2 8h1.4M4.1 4.1l1 1M10.9 10.9l1 1M11.9 4.1l-1 1M5.1 10.9l-1 1" />
  </Icon>
)

// ---- 窗口控件（Win11 的语义：细线、hover 才出背景）-----------------------

export const MinimizeIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 8.5h8" />
  </Icon>
)

export const MaximizeIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="4" y="4" width="8" height="8" rx="1.2" />
  </Icon>
)

export const RestoreIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3.5" y="5.5" width="7" height="7" rx="1.2" />
    <path d="M5.8 5.5V4.4A1.2 1.2 0 017 3.2h4.6A1.2 1.2 0 0112.8 4.4V9a1.2 1.2 0 01-1.2 1.2h-1.1" />
  </Icon>
)

// ---- 顶栏 ----------------------------------------------------------------

/** 命令面板：一个带 › 的方框，比文字 ⌘ 清楚得多。 */
export const CommandIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="3.5" width="11" height="9" rx="1.6" />
    <path d="M6 7l2 1.5-2 1.5" />
    <path d="M9.5 10.2h1.5" />
  </Icon>
)

export const SunIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="2.8" />
    <path d="M8 1.6v1.5M8 12.9v1.5M1.6 8h1.5M12.9 8h1.5M3.5 3.5l1 1M11.5 11.5l1 1M12.5 3.5l-1 1M4.5 11.5l-1 1" />
  </Icon>
)

export const MoonIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13 9.6A5.6 5.6 0 016.4 3a5.6 5.6 0 106.6 6.6z" />
  </Icon>
)

export const GitBranchIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="4.5" cy="4" r="1.6" />
    <circle cx="4.5" cy="12" r="1.6" />
    <circle cx="11.5" cy="6.5" r="1.6" />
    <path d="M4.5 5.6v4.8M11.5 8.1a3 3 0 01-3 3h-1.6" />
  </Icon>
)

// ---- 视图模式 ------------------------------------------------------------

export const ViewDetailIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
  </Icon>
)

export const ViewGridIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
    <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
  </Icon>
)

export const ViewListIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5.5 4h8M5.5 8h8M5.5 12h8" />
    <path d="M2.5 4h.01M2.5 8h.01M2.5 12h.01" strokeWidth={2} />
  </Icon>
)

export const ViewContentIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3.5" y="2.5" width="9" height="11" rx="1.2" />
    <path d="M5.8 6h4.4M5.8 8.5h4.4M5.8 11h2.6" />
  </Icon>
)

export const ViewWallIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="3" width="5" height="7" rx="1" />
    <rect x="9" y="3" width="4.5" height="4.5" rx="1" />
    <rect x="9" y="9" width="4.5" height="4" rx="1" />
    <rect x="2.5" y="11.5" width="5" height="1.5" rx="0.75" />
  </Icon>
)

export const ViewInfoIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 12.5h11" />
    <path d="M4.5 12.5V8M7.5 12.5V4.5M10.5 12.5V7M13 12.5V9.5" />
  </Icon>
)

/** 目录对比：两栏并排。 */
export const ViewCompareIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="1.8" y="3" width="5.2" height="10" rx="1.1" />
    <rect x="9" y="3" width="5.2" height="10" rx="1.1" />
  </Icon>
)

// ---- 布局 / 面板 ---------------------------------------------------------

export const SplitIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="3" width="11" height="10" rx="1.4" />
    <path d="M8 3v10" />
  </Icon>
)

export const ExpandIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9.5 2.5h4v4" />
    <path d="M13.5 2.5L9 7" />
    <path d="M6.5 13.5h-4v-4" />
    <path d="M2.5 13.5L7 9" />
  </Icon>
)

export const PanelIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="3" width="11" height="10" rx="1.4" />
    <path d="M2.5 9.5h11" />
  </Icon>
)

export const ActivityIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 8h3l2-4.5L9.5 12l2-4h2.5" />
  </Icon>
)

// ---- 文件类型 ------------------------------------------------------------

export const FolderIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 5.5h12v6.9a1.1 1.1 0 01-1.1 1.1H3.1A1.1 1.1 0 012 12.4V5.5z" />
    <path d="M2 5.5l1.5-2.1h3.1l1.2 1.4h4.6" />
  </Icon>
)

export const FileIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9 2.5H4.6a1.1 1.1 0 00-1.1 1.1v8.8a1.1 1.1 0 001.1 1.1h6.8a1.1 1.1 0 001.1-1.1V6z" />
    <path d="M9 2.5V5a1 1 0 001 1h2.5" />
  </Icon>
)

export const ImageIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="3" width="11" height="10" rx="1.4" />
    <circle cx="6" cy="6.4" r="1.1" />
    <path d="M3.2 11.6l3.3-3.1 2.5 2.3 1.6-1.4 2.2 2" />
  </Icon>
)

export const VideoIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="4" width="8" height="8" rx="1.4" />
    <path d="M10.5 7.4l3-1.7v4.6l-3-1.7z" />
  </Icon>
)

export const AudioIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6.5 11.5V4.2l6-1.2v7" />
    <circle cx="4.8" cy="11.6" r="1.7" />
    <circle cx="10.8" cy="10.4" r="1.7" />
  </Icon>
)

export const CodeIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5.5 5L2.8 8l2.7 3M10.5 5l2.7 3-2.7 3" />
  </Icon>
)

export const MarkdownIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="1.8" y="4" width="12.4" height="8" rx="1.2" />
    <path d="M4 10V6.2l1.8 2 1.8-2V10" />
    <path d="M10.6 6.2v2.6M9.4 7.8l1.2 1.4 1.2-1.4" />
  </Icon>
)

export const TableIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="3.5" width="11" height="9" rx="1.2" />
    <path d="M2.5 6.8h11M6.5 6.8v5.7" />
  </Icon>
)

export const ArchiveIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="3" width="11" height="3.2" rx="1" />
    <path d="M3.6 6.2v5.6a1.2 1.2 0 001.2 1.2h6.4a1.2 1.2 0 001.2-1.2V6.2" />
    <path d="M8 8.2v2.4" />
  </Icon>
)

export const WebIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="5.8" />
    <path d="M2.4 8h11.2" />
    <path d="M8 2.2c1.6 1.6 2.4 3.6 2.4 5.8S9.6 12.2 8 13.8C6.4 12.2 5.6 10.2 5.6 8S6.4 3.8 8 2.2z" />
  </Icon>
)

export const Code2Icon = CodeIcon

// ---- 侧边栏 --------------------------------------------------------------

export const StarIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 2.3l1.75 3.6 3.95.55-2.86 2.78.68 3.94L8 11.28l-3.52 1.89.68-3.94L2.3 6.45l3.95-.55z" />
  </Icon>
)

export const TagIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.6 8.4V3.1h5.3l5.1 5.1-5.3 5.3z" />
    <path d="M5.4 5.9h.01" strokeWidth={2} />
  </Icon>
)

export const WorkspaceIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2.5" y="3" width="11" height="10" rx="1.4" />
    <path d="M6 3v10" />
  </Icon>
)

export const DriveIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="2" y="4.5" width="12" height="7" rx="1.4" />
    <path d="M2 9h12" />
    <path d="M4.4 6.8h.01M6.4 6.8h.01" strokeWidth={2} />
  </Icon>
)

export const HomeIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.8 7.4L8 2.8l5.2 4.6" />
    <path d="M4.2 6.6v6.1a.9.9 0 00.9.9h5.8a.9.9 0 00.9-.9V6.6" />
  </Icon>
)

// ---- 操作 ----------------------------------------------------------------

export const TrashIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.8 4.4h10.4" />
    <path d="M5.6 4.4V3.2a.8.8 0 01.8-.8h3.2a.8.8 0 01.8.8v1.2" />
    <path d="M4.2 4.4l.6 8.2a1 1 0 001 .9h4.4a1 1 0 001-.9l.6-8.2" />
  </Icon>
)

export const RenameIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M10.4 2.8l2.8 2.8-7 7-3.4.6.6-3.4z" />
  </Icon>
)

export const UndoIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 8.5h6.5a3 3 0 010 6" />
    <path d="M5.6 5.9L3 8.5l2.6 2.6" />
  </Icon>
)

export const StagingIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 5.5h11v7a1 1 0 01-1 1h-9a1 1 0 01-1-1v-7z" />
    <path d="M8 2.2v6.4M5.6 6.2L8 8.6l2.4-2.4" />
  </Icon>
)

export const PinIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6 2.5h4l-.7 3.3 2.2 2.6H4.5l2.2-2.6z" />
    <path d="M8 8.4v4.6" />
  </Icon>
)

export const ExternalIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7 3.5H3.6a1.1 1.1 0 00-1.1 1.1v7.8a1.1 1.1 0 001.1 1.1h7.8a1.1 1.1 0 001.1-1.1V9" />
    <path d="M9.5 2.5h4v4M13.5 2.5L8 8" />
  </Icon>
)
