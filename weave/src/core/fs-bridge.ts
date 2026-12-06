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
      /** App version and update check. Read-only: never downloads or installs. */
      appInfo?: {
        version(): Promise<string>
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

export async function createFolder(dir: string, name: string): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  return window.weave!.fsWrite.createFolder(dir, name)
}

export async function renameEntry(target: string, newName: string): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  return window.weave!.fsWrite.rename(target, newName)
}

export async function moveEntries(paths: string[], destDir: string): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  return window.weave!.fsWrite.move(paths, destDir)
}

export async function copyEntries(paths: string[], destDir: string): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  return window.weave!.fsWrite.copy(paths, destDir)
}

export async function trashEntries(paths: string[]): Promise<OpResult> {
  if (!isElectron()) return NO_WRITE
  return window.weave!.fsWrite.trash(paths)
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

