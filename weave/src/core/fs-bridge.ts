/**
 * Filesystem bridge.
 *
 * One async API for both runtimes:
 *   - Electron: real disk, over the preload IPC channels
 *   - browser:  the in-memory mock, so the prototype stays runnable standalone
 *
 * Always async so components have a single code path.
 */

import type { FileEntry } from './types'
import { listDirectory as mockList, MOCK_ROOT } from '../mock/fs'
import { useEffect, useState } from 'react'

interface WeaveFsBridge {
  roots(): Promise<string[]>
  list(path: string): Promise<{ ok: boolean; path: string; entries: FileEntry[]; error?: string }>
  stat(path: string): Promise<{ ok: boolean; entry?: FileEntry; error?: string }>
  read(path: string, limit?: number): Promise<{ ok: boolean; text?: string; size?: number; error?: string }>
  readBinary(
    path: string,
    max?: number,
  ): Promise<{ ok: boolean; base64?: string; mime?: string; size?: number; error?: string }>
  thumbnail(path: string, maxSize?: number): Promise<ThumbnailResult>
  imageInfo(path: string): Promise<ImageInfo>
}

/**
 * The non-image preview channels: PDF, archives and video.
 *
 * Metadata only. The renderer never receives bytes or a `file://` URL for these
 * formats — the document CSP forbids local sources, and handing one to the page
 * would be a security escape hatch. Opening happens through `open()`, which asks
 * the main process to hand the file to the OS.
 */
interface WeavePreviewBridge {
  pdfInfo(path: string): Promise<PdfInfo>
  archiveList(path: string): Promise<ArchiveListing>
  videoInfo(path: string): Promise<VideoInfo>
  officeInfo(path: string): Promise<OfficeInfo>
  open(path: string): Promise<PreviewOpenResult>
}

/**
 * 本地摄入管道：把一个文件夹扫进它自带的知识库（事件日志 + 投影）。
 *
 * 扫描是幂等的，调用方可以放心重复调用；轮询是进程内的定时比对，不用
 * fs.watch（网络盘 / OneDrive 的 watcher 不可靠）。
 */
interface WeaveIngestBridge {
  scan(request: { path: string; maxEntries?: number }): Promise<IngestScanResult>
  watch(request: { path: string; enabled?: boolean; intervalMs?: number }): Promise<IngestWatchResult>
  watchState(request: { path: string }): Promise<IngestWatchState>
}

/**
 * 目录对比与文本差异。
 *
 * 两个入口都是只读的：对比不做任何写入，差异也只读文件内容。真正的递归遍历、
 * 状态判定与行级 LCS 在 electron/compare.cjs，这里只做类型与 IPC 转发。
 */
interface WeaveCompareBridge {
  dirs(request: {
    left: string
    right: string
    maxDepth?: number
    maxEntries?: number
  }): Promise<CompareDirsResult>
  diff(request: { left: string; right: string }): Promise<TextDiffResult>
}

declare global {
  interface Window {
    weave?: {
      runtime: { platform: string; isElectron: boolean; versions: Record<string, string> }
      fs: WeaveFsBridge
      preview?: WeavePreviewBridge
      ingest?: WeaveIngestBridge
      /** Git 状态：只读；不是仓库 / 找不到 git 也会结构化返回，不抛。 */
      git?: {
        status(folder: string): Promise<GitStatusResult>
      }
      compare?: WeaveCompareBridge
      browser?: {
        registerPane(paneId: string, guestId: number): Promise<{ ok: boolean; error?: string }>
        unregisterPane(paneId: string): Promise<{ ok: boolean }>
        evaluate(paneId: string, expression: string): Promise<{ ok: boolean; value?: unknown; error?: string }>
        navigate(paneId: string, url: string): Promise<{ ok: boolean; url?: string; error?: string }>
        state(paneId: string): Promise<{ ok: boolean; url?: string; title?: string; error?: string }>
        listPanes(): Promise<string[]>
        snapshot(paneId: string): Promise<{
          ok: boolean
          snapshot?: {
            url: string
            title: string
            headings: string[]
            text: string
            elements: {
              i: number
              tag: string
              text: string
              type?: string
              role?: string
              href?: string
              name?: string
              ph?: string
              disabled?: boolean
              checked?: boolean
            }[]
            truncated: boolean
          }
          error?: string
        }>
        click(paneId: string, index: number): Promise<{ ok: boolean; tag?: string; error?: string }>
        type(paneId: string, index: number, text: string): Promise<{ ok: boolean; tag?: string; error?: string }>
        extract(
          paneId: string,
          spec: { root: string; fields: Record<string, { selector?: string; attr?: string }>; limit?: number },
        ): Promise<{ ok: boolean; count?: number; rows?: Record<string, string | null>[]; error?: string }>
        table(
          paneId: string,
          selector?: string,
        ): Promise<{ ok: boolean; headers?: string[]; rows?: string[][]; rowCount?: number; error?: string }>
        capture(
          paneId: string,
          format: 'html' | 'text',
        ): Promise<{ ok: boolean; content?: string; error?: string }>
        saveCapture(request: {
          url?: string
          name?: string
          format?: string
          content: string
        }): Promise<{ ok: boolean; path?: string; bytes?: number; error?: string }>
        outputRoot(): Promise<string>
        challenge(paneId: string): Promise<{
          ok: boolean
          challenge?: boolean
          kind?: string
          title?: string
          hasPasswordField?: boolean
          hint?: string
          error?: string
        }>
      }
      policy?: {
        get(): Promise<{ allow: string[]; deny: string[]; limit: { max: number; windowMs: number } }>
        set(next: {
          allow?: string[]
          deny?: string[]
          limit?: { max: number; windowMs: number }
        }): Promise<{ allow: string[]; deny: string[]; limit: { max: number; windowMs: number } }>
        check(url: string): Promise<{ ok: boolean; host?: string; code?: string; error?: string }>
      }
      /**
       * 撤销：可逆操作记录。
       *
       * 记录落在每个文件夹自己的 `.folder/undo.log`，不是全局一张表：撤销的语义
       * 是"这个目录里发生过什么"，跨目录聚合只会让"撤到别的盘"这种误操作变成
       * 可能。主进程写入前会再过一遍 allowlist。
       */
      undo?: {
        record(
          folder: string,
          entry: UndoRecordInput,
        ): Promise<{ ok: boolean; entry?: UndoEntry; error?: string }>
        list(
          folder: string,
          limit?: number,
        ): Promise<{ ok: boolean; folder?: string; entries: UndoEntry[]; error?: string }>
        undo(folder: string, id: string): Promise<UndoResult>
      }
      /** AI 审计（只读）：谁在何时对哪个目标做了什么、结果如何。 */
      audit?: {
        recent(limit?: number): Promise<{ ok: boolean; entries: AuditEntry[] }>
      }

      /**
       * 耐久任务：建索引、批量重命名、大文件复制的进度与结果。
       *
       * 任务日志是全局一份、落盘的：界面切换目录/刷新窗口之后仍能看到；重启后
       * 上次没跑完的任务会被标记为 interrupted，而不是假装还在跑。
       */
      jobs?: {
        list(limit?: number): Promise<JobListResult>
        cancel(id: string): Promise<JobCancelResult>
      }

      /**
       * 内容标识与重复检测：只读。
       *
       * 算法是 SHA-256（Node 内置，不引第三方依赖）；路径由主进程再过一遍
       * allowlist —— 渲染层能浏览到哪里，哈希就只能算到哪里。
       */
      hash?: {
        file(path: string): Promise<HashFileResult>
        duplicates(request: {
          folder: string
          maxFiles?: number
          maxDepth?: number
        }): Promise<DuplicateScanResult>
      }

      /** AI provider 插件：列表、安装、卸载、从插件源安装。 */
      ai?: {        list(): Promise<
          {
            id: string
            name: string
            version: string
            description: string
            format: string
            note: string
            restart: string
            source: 'builtin' | 'installed'
            installed: boolean
            targetPath: string | null
            targetExists: boolean
            connected: boolean
            invalid?: boolean
            errors?: string[]
          }[]
        >
        install(id: string): Promise<{
          ok: boolean
          providerId?: string
          configPath?: string | null
          message?: string
          needsRestart?: boolean
          error?: string
        }>
        uninstall(id: string): Promise<{ ok: boolean; providerId?: string; message?: string; error?: string }>
        installFromUrl(url: string): Promise<{
          ok: boolean
          providerId?: string
          name?: string
          message?: string
          error?: string
        }>
      }
      /** App version and update check. Read-only: never downloads or installs. */
      appInfo?: {
        version(): Promise<string>
        setUpdateToken(token: string): Promise<{ ok: boolean; hasToken?: boolean; error?: string }>
        hasUpdateToken(): Promise<boolean>
        checkUpdate(): Promise<{
          ok: boolean
          current: string
          latest: string | null
          hasUpdate: boolean
          name?: string | null
          notes?: string | null
          downloadUrl?: string | null
          publishedAt?: string | null
          error?: string
        }>
        openExternal(url: string): Promise<boolean>
      }

      plugins?: {
        list(): Promise<
          {
            id: string
            name: string
            version: string | null
            description: string
            enabled: boolean
            valid: boolean
            errors: string[]
            hasMcp: boolean
            hasPanel: boolean
            panel: { title: string; url: string } | null
            tools: string[]
          }[]
        >
        setEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }>
        reload(): Promise<unknown>
        root(): Promise<string>
      }
      fsWrite: {
        createFolder(dir: string, name: string): Promise<OpResult>
        rename(target: string, newName: string): Promise<OpResult>
        move(paths: string[], destDir: string): Promise<OpResult>
        copy(paths: string[], destDir: string): Promise<OpResult>
        trash(paths: string[]): Promise<OpResult>
        undo(): Promise<{ ok: boolean; label?: string; error?: string }>
        undoDepth(): Promise<number>
      }
    }
  }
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

export function isElectron(): boolean {
  return Boolean(window.weave?.runtime?.isElectron && window.weave?.fs)
}

/** Root the UI opens on: the mock tree in a browser, the home directory in Electron. */
export async function defaultRoot(): Promise<string> {
  if (!isElectron()) return MOCK_ROOT
  const roots = await window.weave!.fs.roots()
  return roots.find((r) => /Users|home/i.test(r)) ?? roots[0] ?? MOCK_ROOT
}

export interface ListResult {
  ok: boolean
  path: string
  entries: FileEntry[]
  error?: string
  /** True when the data came from the mock, so the UI can say so. */
  mocked: boolean
}

export async function listDirectory(path: string): Promise<ListResult> {
  if (!isElectron()) {
    return { ok: true, path, entries: mockList(path), mocked: true }
  }
  const result = await window.weave!.fs.list(path)
  return { ok: result.ok, path: result.path, entries: result.entries ?? [], error: result.error, mocked: false }
}

export async function statEntry(path: string): Promise<FileEntry | undefined> {
  if (!isElectron()) {
    // The mock has no random-access stat; look the entry up in its parent.
    const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    const parent = index > 0 ? path.slice(0, index) : MOCK_ROOT
    const name = path.slice(index + 1)
    return mockList(parent).find((entry) => entry.name === name)
  }
  const result = await window.weave!.fs.stat(path)
  return result.ok ? result.entry : undefined
}

export async function readTextFile(
  path: string,
  limit?: number,
): Promise<{ ok: boolean; text?: string; size?: number; error?: string }> {
  if (!isElectron()) {
    return { ok: false, error: '浏览器原型不读取真实文件' }
  }
  return window.weave!.fs.read(path, limit)
}

/** Read a file as a data URL for image previews. */
export async function readImageDataUrl(
  path: string,
): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
  if (!isElectron()) return { ok: false, error: '浏览器原型不读取真实文件' }
  const result = await window.weave!.fs.readBinary(path)
  if (!result.ok || !result.base64) return { ok: false, error: result.error ?? '读取失败' }
  return { ok: true, dataUrl: `data:${result.mime ?? 'application/octet-stream'};base64,${result.base64}` }
}

/**
 * Ask the main process for a small thumbnail of an image.
 *
 * The main process validates the path, caps the decoded edge and caches by
 * (path, mtime, size), so callers are free to ask per tile while scrolling.
 * Gallery views call this lazily and keep their colour placeholder until the
 * promise settles.
 */
export async function loadThumbnail(path: string, maxSize = 192): Promise<ThumbnailResult> {
  if (!isElectron()) {
    return { ok: false, reason: 'unavailable', error: '浏览器原型不生成缩略图' }
  }
  return window.weave!.fs.thumbnail(path, maxSize)
}

/** Pixel size and EXIF summary for an image; never throws. */
export async function loadImageInfo(path: string): Promise<ImageInfo> {
  if (!isElectron()) {
    return { ok: false, reason: 'unavailable', error: '浏览器原型不读取图片元信息' }
  }
  return window.weave!.fs.imageInfo(path)
}

/* ---------------------------------------------------------------------------
 * Non-image previews (PDF / archive / video / Office)
 *
 * All of them are metadata-only reads. A failure is a value with a `reason`, so a
 * card can explain why it is degraded instead of rendering nothing — and the
 * "open in the system application" affordance stays available even then.
 * ------------------------------------------------------------------------- */

const PREVIEW_UNAVAILABLE: PreviewOpenResult = {
  ok: false,
  reason: 'unavailable',
  error: '浏览器原型不读取真实文件',
}

/** Page count and the document info dictionary of a PDF. */
export async function loadPdfInfo(path: string): Promise<PdfInfo> {
  if (!isElectron() || !window.weave?.preview) {
    return { ok: false, reason: 'unavailable', error: '浏览器原型不读取 PDF 元信息' }
  }
  return window.weave.preview.pdfInfo(path)
}

/** Central-directory listing of a ZIP archive. */
export async function loadArchiveListing(path: string): Promise<ArchiveListing> {
  if (!isElectron() || !window.weave?.preview) {
    return { ok: false, reason: 'unavailable', error: '浏览器原型不读取压缩包目录' }
  }
  return window.weave.preview.archiveList(path)
}

/** Duration and frame size from a video container header. */
export async function loadVideoInfo(path: string): Promise<VideoInfo> {
  if (!isElectron() || !window.weave?.preview) {
    return { ok: false, reason: 'unavailable', error: '浏览器原型不读取视频元信息' }
  }
  return window.weave.preview.videoInfo(path)
}

/** Headings and paragraphs (docx) or sheet tables (xlsx) of an Office document. */
export async function loadOfficeInfo(path: string): Promise<OfficeInfo> {
  if (!isElectron() || !window.weave?.preview) {
    return { ok: false, reason: 'unavailable', error: '浏览器原型不读取 Office 文档内容' }
  }
  return window.weave.preview.officeInfo(path)
}

/**
 * Hand a file to the OS default application.
 *
 * This is the only way a preview can "open" a file: the page never loads local
 * content itself. The main process re-validates the path first.
 */
export async function openInSystemApp(path: string): Promise<PreviewOpenResult> {
  if (!isElectron() || !window.weave?.preview) return PREVIEW_UNAVAILABLE
  return window.weave.preview.open(path)
}

/** Suggested starting folders for the navigation tree. */
export async function browseRoots(): Promise<{ label: string; path: string }[]> {
  if (!isElectron()) {
    return [
      { label: '项目A', path: `${MOCK_ROOT}/项目A` },
      { label: '素材', path: `${MOCK_ROOT}/素材` },
    ]
  }
  const roots = await window.weave!.fs.roots()
  return roots.map((root) => {
    const trimmed = root.replace(/[\\/]+$/, '')
    const label = trimmed.split(/[\\/]/).pop() || root
    return { label, path: root }
  })
}

/* ---------------------------------------------------------------------------
 * Write operations
 *
 * In a browser these report "not available" rather than silently doing
 * nothing, so the prototype never lies about having changed a file.
 * ------------------------------------------------------------------------- */

const NO_WRITE: OpResult = { ok: false, error: '浏览器原型不写入真实文件' }

export function canWrite(): boolean {
  return isElectron()
}

/* 写操作之后自动留下撤销记录。
 *
 * 重命名对话框和暂存区粘贴直接调用这一层，不经过动作表；记录放在这里，它们才
 * 不会成为"能改文件却不能撤销"的后门。走动作表的调用传 `{ record: false }`，
 * 由动作层显式记录（同一次操作只落一条）。
 */
function dirnameOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : path
}

function basenameOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index >= 0 ? path.slice(index + 1) : path
}

/**
 * 往指定文件夹的 undo.log 追加一条记录。
 *
 * 刻意吞掉异常：记录失败不能让一次已经成功的文件操作看起来失败——那会诱使用户
 * 重复操作。失败时活动面板会少一条，但文件状态是对的。
 */
export async function recordUndoEntry(folder: string, entry: UndoRecordInput): Promise<boolean> {
  const bridge = window.weave?.undo
  if (!isElectron() || !bridge || !folder) return false
  try {
    const result = await bridge.record(folder, entry)
    return Boolean(result?.ok)
  } catch {
    return false
  }
}

/**
 * 读最近的操作记录（新的在前）。
 *
 * 历史是**全局**的：切目录、换窗格都看得到同一份。folder 只作为可选的作用域
 * 提示传给主进程做 allowlist 校验，不再决定读哪个文件。
 * 浏览器原型没有真实文件，返回空。
 */
export async function listUndoEntries(folder?: string, limit = 50): Promise<UndoEntry[]> {
  const bridge = window.weave?.undo
  if (!isElectron() || !bridge) return []
  try {
    const result = await bridge.list(folder ?? '', limit)
    return result?.ok && Array.isArray(result.entries) ? result.entries : []
  } catch {
    return []
  }
}

/** 撤销一条记录。失败也返回结构化结果，调用方负责把它说给用户听。 */
export async function undoEntry(folder: string | undefined, id: string): Promise<UndoResult> {
  const bridge = window.weave?.undo
  if (!isElectron() || !bridge) {
    return { ok: false, kind: null, message: '浏览器原型没有可撤销的操作' }
  }
  try {
    return await bridge.undo(folder ?? '', id)
  } catch (error) {
    return { ok: false, kind: null, message: String((error as Error)?.message ?? error) }
  }
}

/** 读最近的 AI 审计记录。只读；失败返回空表而不是抛错。 */
export async function readAuditEntries(limit = 50): Promise<AuditEntry[]> {
  const bridge = window.weave?.audit
  if (!isElectron() || !bridge) return []
  try {
    const result = await bridge.recent(limit)
    return result?.ok && Array.isArray(result.entries) ? result.entries : []
  } catch {
    return []
  }
}

export async function createFolder(
  dir: string,
  name: string,
  options?: WriteRecordOptions,
): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  const result = await window.weave!.fsWrite.createFolder(dir, name)
  if (result.ok && result.path && options?.record !== false) {
    await recordUndoEntry(dir, {
      kind: 'newFolder',
      reversible: true,
      before: { parent: dir },
      after: { path: result.path, name },
    })
  }
  return result
}

export async function renameEntry(
  target: string,
  newName: string,
  options?: WriteRecordOptions,
): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  const result = await window.weave!.fsWrite.rename(target, newName)
  if (result.ok && result.from && result.to && options?.record !== false) {
    await recordUndoEntry(dirnameOf(result.from), {
      kind: 'rename',
      reversible: true,
      before: { path: result.from, name: basenameOf(result.from) },
      after: { path: result.to, name: basenameOf(result.to) },
    })
  }
  return result
}

export async function moveEntries(
  paths: string[],
  destDir: string,
  options?: WriteRecordOptions,
): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  const result = await window.weave!.fsWrite.move(paths, destDir)
  if (result.ok && options?.record !== false) {
    // 一次移动多个文件就记多条：撤销的粒度必须是"一个文件回到原位"，否则撤到
    // 一半失败时，用户没法只救回其中几个。
    for (const item of result.moved ?? []) {
      await recordUndoEntry(dirnameOf(item.from), {
        kind: 'move',
        reversible: true,
        before: { from: item.from },
        after: { to: item.to },
      })
    }
  }
  return result
}

export async function copyEntries(paths: string[], destDir: string): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  return window.weave!.fsWrite.copy(paths, destDir)
}

export async function trashEntries(paths: string[], options?: WriteRecordOptions): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  const result = await window.weave!.fsWrite.trash(paths)
  if (result.ok && result.trashed?.length && options?.record !== false) {
    // 删除记一条**不可逆**记录：回收站由操作系统持有，进程内还原不了。写清楚，
    // 比假装能撤更诚实——用户会去回收站找，而不是在活动面板里反复点撤销。
    await recordUndoEntry(dirnameOf(result.trashed[0]), {
      kind: 'delete',
      reversible: false,
      before: { paths: result.trashed },
      after: { trashed: true },
    })
  }
  return result
}

export async function undoLast(): Promise<{ ok: boolean; label?: string; error?: string }> {
  if (!isElectron()) return { ok: false, error: '浏览器原型没有可撤销的操作' }
  return window.weave!.fsWrite.undo()
}

export async function undoDepth(): Promise<number> {
  if (!isElectron()) return 0
  return window.weave!.fsWrite.undoDepth()
}

/* ---------------------------------------------------------------------------
 * 本地摄入（扫描 / 轮询）
 *
 * 这一层只做类型与 IPC 转发：真正的差异判断、事件写入、幂等在 electron/ingest.cjs。
 * 浏览器原型没有真实目录，直接返回"不可用"而不是假装扫过了。
 * ------------------------------------------------------------------------- */

/** 一次扫描的差异结果。幂等：没有变化时 created/updated/deleted 都是 0。 */
export interface IngestScanResult {
  ok: boolean
  folder?: string
  created?: number
  updated?: number
  deleted?: number
  /** 本次没有任何变化的投影条目数（含维持删除状态的墓碑）。 */
  unchanged?: number
  durationMs?: number
  /** 磁盘上扫到的文件数。 */
  scanned?: number
  /** 命中条目上限或深度上限时为 true；此时不做删除判定。 */
  truncated?: boolean
  truncatedReason?: string
  /** 读不了的文件/目录数；非 0 时本次不做删除判定。 */
  unreadable?: number
  /** 本次写进事件日志的事件数；0 表示幂等命中。 */
  events?: number
  headSeq?: number | null
  /** 同一文件夹已有扫描在跑且调用方要求 ifBusy:'busy' 时为 true。 */
  busy?: boolean
  error?: string
}

/** 开关轮询的结果。 */
export interface IngestWatchResult {
  ok: boolean
  folder?: string
  watching?: boolean
  intervalMs?: number
  error?: string
}

/** 轮询的当前状态，供 UI 显示"现在到底有没有在盯"。 */
export interface IngestWatchState {
  folder: string
  watching: boolean
  intervalMs?: number
  startedAt?: string
  ticks?: number
  changes?: number
  skipped?: number
  lastCheckAt?: string | null
  lastChangeAt?: string | null
  lastScan?: IngestScanResult | null
  lastError?: string
}

const NO_INGEST: IngestScanResult = { ok: false, error: '浏览器原型不扫描本地目录' }

/** 触发一次扫描：磁盘 → 事件日志 → 投影。幂等，可重复调用。 */
export async function scanFolderIntoKnowledge(
  folder: string,
  options?: { maxEntries?: number },
): Promise<IngestScanResult> {
  if (!isElectron() || !window.weave?.ingest) return { ...NO_INGEST }
  return window.weave.ingest.scan({ path: folder, ...options })
}

/** 打开 / 关闭文件夹的轮询监视。 */
export async function setFolderWatch(
  folder: string,
  enabled: boolean,
  options?: { intervalMs?: number },
): Promise<IngestWatchResult> {
  if (!isElectron() || !window.weave?.ingest) {
    return { ok: false, watching: false, error: '浏览器原型不监视本地目录' }
  }
  return window.weave.ingest.watch({ path: folder, enabled, ...options })
}

/** 查询某个文件夹是否正在被轮询监视。 */
export async function folderWatchState(folder: string): Promise<IngestWatchState> {
  if (!isElectron() || !window.weave?.ingest) return { folder, watching: false }
  return window.weave.ingest.watchState({ path: folder })
}

/* ---------------------------------------------------------------------------
 * 目录对比与文本差异
 *
 * 判定规则与算法全在 electron/compare.cjs（纯 Node，verify-compare 脱离桌面壳
 * 直接跑）。这一层只转发，因此浏览器原型明确回答"不可用"而不是假装比过了。
 * ------------------------------------------------------------------------- */

/** 单条目的对比状态；与 compare.cjs 的 STATUS 一一对应。 */
export type CompareStatus =
  | 'same'
  | 'left-only'
  | 'right-only'
  | 'newer-left'
  | 'newer-right'
  | 'different-size'

export interface CompareEntry {
  path: string
  status: CompareStatus
  left?: { size: number; modified: number }
  right?: { size: number; modified: number }
}

export interface CompareSummary {
  same: number
  leftOnly: number
  rightOnly: number
  differ: number
  total: number
}

export interface CompareDirsResult {
  ok: boolean
  entries?: CompareEntry[]
  summary?: CompareSummary
  left?: { path: string; scanned: number }
  right?: { path: string; scanned: number }
  /** 命中深度/条目上限时为 true：此时结果不是完整对比。 */
  truncated?: boolean
  truncatedReason?: string
  /** 读不了的路径数（权限、占用等），这些路径没有参与对比。 */
  unreadable?: number
  durationMs?: number
  /** 哪一侧出错：left / right。 */
  side?: 'left' | 'right'
  error?: string
}

export type DiffHunkType = 'equal' | 'add' | 'remove'

export interface DiffHunk {
  type: DiffHunkType
  lines: string[]
}

export interface TextDiffStats {
  added: number
  removed: number
  /** LCS 匹配上的行数；恒有 equal+removed=左行数、equal+added=右行数。 */
  equal: number
  linesLeft: number
  linesRight: number
}

export interface TextDiffResult {
  ok: boolean
  hunks?: DiffHunk[]
  stats?: TextDiffStats
  identical?: boolean
  left?: { path: string; lines: number; size: number }
  right?: { path: string; lines: number; size: number }
  /** 机器可读的失败原因：not-text / too-large / too-long / not-found / not-allowed。 */
  reason?: string
  side?: 'left' | 'right'
  error?: string
  durationMs?: number
}

const NO_COMPARE: CompareDirsResult = { ok: false, error: '浏览器原型不对比真实目录' }
const NO_DIFF: TextDiffResult = { ok: false, error: '浏览器原型不读取真实文件' }

/** 递归对比两个目录：同一条相对路径逐条判定状态。 */
export async function compareDirectories(
  left: string,
  right: string,
  options?: { maxDepth?: number; maxEntries?: number },
): Promise<CompareDirsResult> {
  if (!isElectron() || !window.weave?.compare) return { ...NO_COMPARE }
  return window.weave.compare.dirs({ left, right, ...options })
}

/** 两个文本文件的行级差异。 */
export async function diffTextFiles(left: string, right: string): Promise<TextDiffResult> {
  if (!isElectron() || !window.weave?.compare) return { ...NO_DIFF }
  return window.weave.compare.diff({ left, right })
}

/**
 * 把一个绝对路径变成 `weave-file://` 地址。
 *
 * 图片预览用它代替 `readImageDataUrl`：base64 过 IPC 要编码 + 序列化整份数据
 * （5MB 的图约 37ms、多传 33% 字节），而协议地址只传一个字符串，剩下的
 * 交给 Chromium 流式加载、解码和缓存。
 *
 * 路径校验在主进程的协议处理器里做（fsService.resolveSafe），这里不放开任何权限。
 */
export function weaveFileUrl(filePath: string): string {
  // Windows 盘符里的反斜杠要统一成正斜杠，冒号由协议处理器还原。
  const normalized = filePath.replace(/\\/g, '/')
  return `weave-file://local/${encodeURIComponent(normalized)}`
}
/**
 * 缩略图的协议地址。
 *
 * `v` 用 mtime：文件变了地址就变，Chromium 的缓存自动失效 —— 不需要再接一层
 * 手动失效的 Map。主进程的 LRU 内部也按 (path, mtime, size) 命中。
 */
export function thumbUrl(filePath: string, modified: number, maxSize: number): string {
  const normalized = filePath.replace(/\\/g, '/')
  return `weave-thumb://local/${encodeURIComponent(normalized)}?w=${maxSize}&v=${Math.trunc(modified)}`
}

/* ---------------------------------------------------------------------------
 * 耐久任务与内容标识
 *
 * 这两组都只是转发：主进程负责状态机与路径校验（jobs.cjs / content-hash.cjs，
 * 都是纯 Node、可脱离桌面壳单测）。浏览器原型没有真实任务队列和真实文件，所以
 * 明确回答「不可用」，不返回占位数据。
 * ------------------------------------------------------------------------- */

/** 列出最近的任务（新的在前）。读不到时返回空表，让面板显示诚实的空态。 */
export async function listJobs(limit = 50): Promise<JobEntry[]> {
  if (!isElectron() || !window.weave?.jobs) return []
  try {
    const result = await window.weave.jobs.list(limit)
    return result?.ok && Array.isArray(result.jobs) ? result.jobs : []
  } catch {
    return []
  }
}

/** 请求取消一个任务。只发请求；执行方在安全点停下后状态才会变成 cancelled。 */
export async function cancelJob(id: string): Promise<JobCancelResult> {
  if (!isElectron() || !window.weave?.jobs) {
    return { ok: false, error: '浏览器原型没有真实任务队列' }
  }
  try {
    return await window.weave.jobs.cancel(id)
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) }
  }
}

/** 算一个文件的内容标识（SHA-256，流式）。 */
export async function hashFileContent(filePath: string): Promise<HashFileResult> {
  if (!isElectron() || !window.weave?.hash) {
    return { ok: false, error: '浏览器原型不读取真实文件' }
  }
  try {
    return await window.weave.hash.file(filePath)
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) }
  }
}

/** 扫描一个文件夹，找出内容真正相同的文件。 */
export async function findDuplicateFiles(
  folder: string,
  options?: { maxFiles?: number; maxDepth?: number },
): Promise<DuplicateScanResult> {
  if (!isElectron() || !window.weave?.hash) {
    return { ok: false, error: '浏览器原型不扫描真实目录' }
  }
  try {
    return await window.weave.hash.duplicates({ folder, ...options })
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) }
  }
}

/* ---------------------------------------------------------------------------
 * Git 状态（P2-3）
 *
 * 判定与命令调用全在 electron/git-status.cjs（纯 Node，可脱离桌面壳单测）。
 * 这一层只做三件事：类型、转发、以及一个"按文件夹的短缓存 + 请求合并"。
 *
 * 为什么要缓存/合并：文件列表和顶栏是两个组件，同一次目录切换会各自要一次状态；
 * 直接转发就是每次切目录跑两遍 git。git status 在一次仓库里是几百毫秒级别的，
 * 重复调用会让"切目录"变慢，而状态本身不需要实时到毫秒级。
 *
 * 两个事实必须分开：`isRepo`（这里是不是 Git 仓库）与 `gitAvailable`（这台机器上
 * 有没有能跑的 git）。界面要分别说，不能都落成"没有改动"。
 * ------------------------------------------------------------------------- */

/** 单文件状态码：与 git-status.cjs 的 CODE_LABELS 一一对应。 */
export type GitCode = 'M' | 'A' | 'D' | '?' | 'U' | 'R' | 'C' | 'T'

export interface GitEntry {
  /** 绝对路径，与 FileEntry.path 直接对齐。 */
  path: string
  /** 相对仓库根（`/` 分隔）。 */
  relative: string
  /** 相对当前文件夹（用于显示）。 */
  relativeToFolder: string
  code: GitCode
  /** porcelain 的原始两位状态（` M` / `??` / `UU` …），排查用。 */
  xy: string
  /** 中文标签：修改 / 新增 / 删除 / 未跟踪 / 冲突 / 重命名 / 复制 / 类型变更。 */
  label: string
  /** 重命名/复制的原路径。 */
  original?: string
}

export interface GitCounts {
  total: number
  modified: number
  added: number
  deleted: number
  untracked: number
  conflicted: number
}

export interface GitStatusResult {
  ok: boolean
  folder: string
  isRepo: boolean
  gitAvailable: boolean
  gitExe?: string | null
  gitVersion?: string | null
  repoRoot?: string
  branch?: string | null
  /** HEAD 不在任何分支上（detached），branch 是短哈希。 */
  detached?: boolean
  entries: GitEntry[]
  /** 当前文件夹子树里的改动计数（顶栏用）。 */
  counts?: GitCounts
  /** 整个仓库的改动计数。 */
  repoCounts?: GitCounts
  clean?: boolean
  truncated?: boolean
  /** 给人看的一句话；非仓库/无 git 时也必须有内容。 */
  message?: string
  error?: string
  durationMs?: number
}

/** 状态码 → 设计 token。Git 的惯例色：改黄、增绿、删红、未跟踪灰、冲突红。 */
export function gitCodeColor(code?: string | null): string {
  switch (code) {
    case 'M':
      return 'var(--wg-warn)'
    case 'A':
      return 'var(--wg-ok)'
    case 'D':
      return 'var(--wg-danger)'
    case 'U':
      return 'var(--wg-danger)'
    case 'R':
    case 'C':
    case 'T':
      return 'var(--wg-accent)'
    case '?':
      return 'var(--wg-text-faint)'
    default:
      return 'var(--wg-text-faint)'
  }
}

/** 状态码的中文标签（卡片/提示用）。 */
export function gitCodeLabel(code?: string | null): string {
  switch (code) {
    case 'M':
      return '修改'
    case 'A':
      return '新增'
    case 'D':
      return '删除'
    case '?':
      return '未跟踪'
    case 'U':
      return '冲突'
    case 'R':
      return '重命名'
    case 'C':
      return '复制'
    case 'T':
      return '类型变更'
    default:
      return ''
  }
}

/**
 * Git 状态索引：绝对路径 → 状态码。
 *
 * 键在 Windows 上转小写：`git rev-parse --show-toplevel` 返回的盘符大小写不一定和
 * 用户打开的路径一致，用原样字符串做键会静默丢色标。
 */
export type GitStatusIndex = Record<string, GitCode>

export function isWindowsRuntime(): boolean {
  return window.weave?.runtime?.platform === 'win32'
}

export function gitStatusKey(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+/g, '/')
  return isWindowsRuntime() ? normalized.toLowerCase() : normalized
}

/** 把一次查询结果摊成"每行查一下"的索引。 */
export function gitStatusIndex(result: GitStatusResult | null | undefined): GitStatusIndex | null {
  if (!result?.ok || !result.isRepo || !Array.isArray(result.entries)) return null
  const index: GitStatusIndex = {}
  for (const entry of result.entries) index[gitStatusKey(entry.path)] = entry.code
  return index
}

/** 查索引里某个文件的状态码；没有改动/不在索引里返回 null。 */
export function gitCodeFor(index: GitStatusIndex | null, filePath: string): GitCode | null {
  if (!index) return null
  return index[gitStatusKey(filePath)] ?? null
}

const GIT_STATUS_TTL_MS = 2000
const gitStatusCache = new Map<string, { at: number; value: GitStatusResult }>()
const gitStatusInFlight = new Map<string, Promise<GitStatusResult>>()

const NO_GIT_ELECTRON = (folder: string): GitStatusResult => ({
  ok: false,
  folder,
  isRepo: false,
  gitAvailable: false,
  entries: [],
  message: '浏览器原型没有 Git 状态',
})

/**
 * 查一个文件夹的 Git 状态。
 *
 * `maxAgeMs` 是缓存窗口：默认 2 秒内复用同一结果（目录切换时列表与顶栏各要一次，
 * 不该跑两遍 git）。传 0 强制去问主进程（文件操作之后刷新用），但仍然会合并同一次
 * 未完成的请求。
 */
export async function loadGitStatus(
  folder: string,
  options?: { maxAgeMs?: number },
): Promise<GitStatusResult> {
  if (!folder) {
    return { ok: false, folder: '', isRepo: false, gitAvailable: false, entries: [], message: '没有打开的文件夹' }
  }
  if (!isElectron() || !window.weave?.git) return NO_GIT_ELECTRON(folder)

  const maxAge = Number.isFinite(options?.maxAgeMs) ? Number(options?.maxAgeMs) : GIT_STATUS_TTL_MS
  const cached = gitStatusCache.get(folder)
  if (cached && Date.now() - cached.at <= maxAge) return cached.value

  const pending = gitStatusInFlight.get(folder)
  if (pending) return pending

  const promise = window.weave.git
    .status(folder)
    .then((result) => {
      // 主进程可能返回 undefined / 缺字段（IPC 中断时）：补齐成可渲染的形状，
      // 而不是让组件里到处 ?.。
      const value: GitStatusResult = {
        ...result,
        folder: result?.folder ?? folder,
        isRepo: Boolean(result?.isRepo),
        gitAvailable: Boolean(result?.gitAvailable),
        entries: Array.isArray(result?.entries) ? result.entries : [],
      }
      gitStatusCache.set(folder, { at: Date.now(), value })
      return value
    })
    .catch((error: unknown) => {
      const value: GitStatusResult = {
        ok: false,
        folder,
        isRepo: false,
        gitAvailable: false,
        entries: [],
        error: String((error as Error)?.message ?? error),
        message: `读不到 Git 状态：${String((error as Error)?.message ?? error)}`,
      }
      gitStatusCache.set(folder, { at: Date.now(), value })
      return value
    })
    .finally(() => {
      gitStatusInFlight.delete(folder)
    })

  gitStatusInFlight.set(folder, promise)
  return promise
}

/**
 * 组件用的 Git 状态 hook。
 *
 * `version` 传 store 的 fsRevision：文件操作之后 revision 变，状态跟着重查 ——
 * 否则刚重命名的文件还会带着旧色标停 2 秒。
 */
export function useGitStatus(folder: string, version = 0): GitStatusResult | null {
  const [status, setStatus] = useState<GitStatusResult | null>(() =>
    folder ? (gitStatusCache.get(folder)?.value ?? null) : null,
  )

  useEffect(() => {
    if (!folder) {
      setStatus(null)
      return
    }
    const cached = gitStatusCache.get(folder)?.value ?? null
    if (cached) setStatus(cached)
    let cancelled = false
    void loadGitStatus(folder, { maxAgeMs: 5000 }).then((result) => {
      if (!cancelled) setStatus(result)
    })
    return () => {
      cancelled = true
    }
  }, [folder, version])

  return status
}
/**
 * 监听当前目录的外部改动。
 *
 * 回调里的 `reason` 是 'changed' 或 'gone'：
 *   - changed：目录内容变了，重读即可
 *   - gone：目录已经不在了，重读会拿到错误，界面应如实显示"读不到"，
 *            而不是继续展示上一次成功读到的内容（那会把"不存在"显示成"空"）
 *
 * 返回取消订阅函数。浏览器原型没有真实文件系统，直接返回空函数。
 */
export function watchDirectory(
  path: string,
  onChanged: (payload: { folder: string; reason: string }) => void,
): () => void {
  if (!isElectron() || !path) return () => {}
  const bridge = window.weave?.fs
  if (!bridge?.watch || !bridge?.onChanged) return () => {}
  void bridge.watch(path)
  const off = bridge.onChanged((payload) => {
    // 只理会自己监听的目录：多窗格时各管各的
    if (!payload || payload.folder !== path) return
    onChanged(payload)
  })
  return () => {
    off()
    void bridge.unwatch?.()
  }
}