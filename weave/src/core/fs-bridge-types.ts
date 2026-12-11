/**
 * 文件系统相关的**结果类型**。
 *
 * 从 fs-bridge.ts 拆出来的：那一处同时装着类型声明和函数实现，两边都不好读。
 * 这里是纯声明，没有实现，也几乎不依赖别的东西 ——
 * 所以拆出来不会形成循环依赖（fs-bridge.ts 依赖这里，反向没有）。
 *
 * 拆分的方向很重要：
 *   fs-bridge-types.ts  结果类型（谁都能依赖）
 *   fs-bridge.ts         桥类型 + window 声明 + 函数实现（依赖上面那个）
 *
 * 反过来做（把桥类型拆出去）会形成环 —— 桥类型要引用结果类型，
 * 而结果类型所在的那个文件又需要桥类型。
 */

import type { FileEntry } from './types'

export {
  FileEntry,
}

export interface OpResult {
  ok: boolean
  error?: string
  message?: string
  path?: string
  from?: string
  to?: string
  moved?: { from: string; to: string }[]
  copied?: { from: string; to: string }[]
  trashed?: string[]
}

/* ---------------------------------------------------------------------------
 * 撤销与审计的类型
 *
 * 与 electron/undo-log.cjs 的记录形状一一对应：`before` / `after` 是"还原所需
 * 的全部信息"，不是给人看的摘要。move 记两端的绝对路径，rename 记旧名与新名，
 * newFolder 记建在哪——撤销时不用再猜。
 * ------------------------------------------------------------------------- */

export type UndoKind = 'move' | 'rename' | 'newFolder' | 'delete'

/** 写入侧：id/at/undone 由 undo-log 补齐，调用方只说"做了什么"。 */
export interface UndoRecordInput {
  kind: UndoKind
  reversible?: boolean
  before?: Record<string, unknown>
  after?: Record<string, unknown>
}

/** 读取侧：一条操作历史。 */
export interface UndoEntry {
  id: string
  at: string
  kind: UndoKind
  reversible: boolean
  before: Record<string, unknown>
  after: Record<string, unknown>
  undone?: boolean
  undoneAt?: string
}

/** 撤销结果。失败也是值，message 是给人看的那句话。 */
export interface UndoResult {
  ok: boolean
  kind?: string | null
  message: string
}

/** 审计记录（audit-log.cjs 的形状，只读）。 */
export interface AuditEntry {
  at: string | null
  action: string
  target?: string
  outcome?: 'ok' | 'denied' | 'failed'
  detail?: string
  meta?: Record<string, unknown>
  pid?: number
  raw?: string
}

/* ---------------------------------------------------------------------------
 * 耐久任务的类型
 *
 * 与 electron/jobs.cjs 的记录形状一一对应。status 共五种：一个进行态 + 四个终态：
 *   running     正在跑（执行方还活着）
 *   done        成功结束
 *   failed      失败结束（error 里有可读原因）
 *   cancelled   执行方确认已停下（不是「请求了取消」就算数）
 *   interrupted 重启时发现上次没跑完（进程崩溃/被关掉）
 *
 * total 为 0 表示「总量未知」，界面必须显示不确定进度，不能假装 0/0 已完成。
 * ------------------------------------------------------------------------- */

export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'

export interface JobEntry {
  id: string
  seq: number
  kind: string
  title: string
  status: JobStatus
  total: number
  done: number
  /** 当前阶段，例如「读取事件日志并构建倒排索引」。 */
  phase: string
  detail: string
  meta: Record<string, unknown>
  /** 已发出取消请求（执行方还没确认停下）。 */
  cancelRequested: boolean
  message: string
  error: string
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export interface JobListResult {
  ok: boolean
  jobs: JobEntry[]
  error?: string
}

export interface JobCancelResult {
  ok: boolean
  job?: JobEntry
  error?: string
  /** 成功时的一句说明：「等待执行方在安全点停下」。 */
  note?: string
}

/* ---------------------------------------------------------------------------
 * 内容标识的类型（electron/content-hash.cjs）
 *
 * hash 是 SHA-256 的 64 位十六进制。algorithm 一并返回：将来换算法时，旧结果
 * 不会被误当成新算法的结果。
 * ------------------------------------------------------------------------- */

export interface HashFileResult {
  ok: boolean
  hash?: string
  size?: number
  algorithm?: string
  path?: string
  error?: string
}

export interface DuplicateGroup {
  size: number
  hash: string
  paths: string[]
}

export interface DuplicateScanResult {
  ok: boolean
  folder?: string
  algorithm?: string
  scanned?: number
  hashed?: number
  hashErrors?: number
  groups?: DuplicateGroup[]
  duplicateGroups?: number
  duplicateFiles?: number
  reclaimableBytes?: number
  /** 命中文件数/深度上限时为 true：此时结果不是完整扫描。 */
  truncated?: boolean
  truncatedReason?: string
  unreadable?: number
  error?: string
}

/** 写操作的自动记录开关。 */
export interface WriteRecordOptions {
  /**
   * 默认 true：直接调用这些写函数（重命名对话框、暂存区粘贴）也会留下撤销记录。
   * 走动作表（App.tsx）的调用传 false，并在动作层显式记录一次，避免重复。
   */
  record?: boolean
}

/**
 * Result of one thumbnail request.
 *
 * `reason` is the machine-readable failure ('not-an-image', 'too-large',
 * 'not-allowed', 'decode-failed', 'unavailable' in the browser prototype);
 * `error` is the sentence the UI can show. A failed request is a value, never a
 * rejected promise, because one unreadable file must not break a whole grid.
 */
export interface ThumbnailResult {
  ok: boolean
  dataUrl?: string
  /** Size of the produced thumbnail, not of the original file. */
  width?: number
  height?: number
  /** Pixel size read from the file header, when it was measurable. */
  sourceWidth?: number | null
  sourceHeight?: number | null
  size?: number
  /** True when the main process answered from its LRU instead of decoding. */
  cached?: boolean
  reason?: string
  error?: string
}

export interface ImageExif {
  camera: string | null
  make: string | null
  model: string | null
  orientation: number | null
  takenAt: string | null
  iso: number | null
  fNumber: string | null
  exposureTime: string | null
  focalLength: string | null
}

/** Pixel size plus an EXIF summary, used by the content view. */
export interface ImageInfo {
  ok: boolean
  path?: string
  size?: number
  format?: string | null
  width?: number | null
  height?: number | null
  exif?: ImageExif | null
  /** Ready-to-render one-liner: `6000 × 4000 · JPEG · f/2.8 · 1/250s`. */
  summary?: string
  reason?: string
  error?: string
}

/**
 * PDF metadata, read from the document's own structure.
 *
 * `pageCount` is counted from page objects (with the page tree's `/Count` as the
 * fallback for compressed object streams); a document we cannot read reports
 * `ok: false` with a reason rather than a guessed number.
 */
export interface PdfInfo {
  ok: boolean
  path?: string
  size?: number
  pageCount?: number | null
  title?: string | null
  author?: string | null
  encrypted?: boolean
  /** Machine-readable failure: not-a-pdf, pages-unknown, too-large, not-allowed… */
  reason?: string
  error?: string
  cached?: boolean
}

/** One entry of a ZIP central directory. `size` is the uncompressed size. */
export interface ArchiveEntry {
  name: string
  size: number
  compressedSize: number
  dir: boolean
}

/** A ZIP listing. `total` counts every entry, even ones not returned. */
export interface ArchiveListing {
  ok: boolean
  path?: string
  size?: number
  format?: string
  entries?: ArchiveEntry[]
  total?: number
  totalSize?: number
  truncated?: boolean
  encrypted?: boolean
  reason?: string
  error?: string
  cached?: boolean
}

/** Duration and frame size from a video container header. */
export interface VideoInfo {
  ok: boolean
  path?: string
  size?: number
  format?: string
  durationMs?: number | null
  width?: number | null
  height?: number | null
  reason?: string
  error?: string
  cached?: boolean
}

export interface OfficeHeading {
  level: number
  text: string
}

/** A docx block in document order: a heading or a paragraph. */
export interface OfficeBlock {
  type: 'heading' | 'paragraph'
  level?: number
  text: string
}

/** One worksheet, already parsed into a cell table. */
export interface OfficeSheet {
  name: string
  rows: string[][]
  truncated: boolean
  /** True when cells past the 40-column display cap were dropped. */
  columnsTruncated?: boolean
  /** Rows the sheet really has, when the main process could count them. */
  totalRows?: number | null
  error?: string
}

/**
 * Office document content, read from the ZIP + XML parts by
 * `electron/office-preview.cjs`.
 *
 * The same shape carries both formats: `paragraphs` / `headings` / `blocks` for
 * a docx, `sheets` for an xlsx. Both are display-bounded (500 paragraphs;
 * 200 rows x 40 columns per sheet) and both can say they were cut short instead
 * of pretending the document ended there.
 */
export interface OfficeInfo {
  ok: boolean
  format?: string | null
  path?: string
  size?: number
  reason?: string
  error?: string
  // docx
  title?: string | null
  paragraphs?: string[]
  headings?: OfficeHeading[]
  blocks?: OfficeBlock[]
  wordCount?: number
  charCount?: number
  truncated?: boolean
  // xlsx
  sheets?: OfficeSheet[]
  sheetCount?: number
  sheetsTruncated?: boolean
  sharedStringsTruncated?: boolean
}


/** Result of asking the OS to open a file with its default application. */
export interface PreviewOpenResult {
  ok: boolean
  path?: string
  opened?: boolean
  message?: string
  reason?: string
  error?: string
}

