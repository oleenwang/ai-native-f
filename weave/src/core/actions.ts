/**
 * Action registry.
 *
 * One table drives every entry point: menus, right-click menus, keyboard
 * shortcuts, the command palette, the DSH assistant, and the MCP server.
 * Registering a feature once makes it available everywhere, which is what
 * keeps the UI and the agent from drifting apart.
 *
 * Action ids are permanent: MCP clients call them by id, and "always allow"
 * rules are stored under the id.
 *
 * 操作的身份（id / title / risk / keywords / surfaces / 参数 schema）不再写在这里：
 * 唯一事实源是 contract/operations.json，经 tools/gen-contract.mjs 生成
 * core/generated/operations.ts。这个文件只写**实现**：run / fill / validate / preview。
 */

import type { Location, Risk, WeaveContext } from './types'
import { groupOf } from './permissions'
import { basename, joinPath } from './location'
import { listDirectory, statEntry } from './fs-bridge'
import { ACTION_OPERATIONS, type ActionId } from './generated/operations'

export interface ActionState {
  enabled: boolean
  /** Why the action is unavailable, shown in the palette and given to the model. */
  why?: string
}

/**
 * validate 的结果。
 *
 * 与 fill 不同：fill 回答"这个操作现在可不可用"（菜单置灰用），validate 回答
 * "这次调用的参数能不能安全执行"，并且可以规范化参数（补全绝对路径、去重）。
 * 不通过时 why 是给人（和模型）读的一句话，不是错误码。
 */
export interface ActionValidation extends ActionState {
  /** 规范化后的参数。预演和执行都用它，避免两边看到不同的参数。 */
  normalized?: Record<string, unknown>
}

/** 预演里的一条改动。与 docs/ops-preview.md 一一对应。 */
export type PreviewChange =
  | { kind: 'create'; path: string }
  | { kind: 'delete'; path: string; size?: number }
  | { kind: 'move'; from: string; to: string }
  | { kind: 'rename'; from: string; to: string }
  | { kind: 'overwrite'; path: string; size?: number; replacedSize?: number }

/**
 * 执行后会长什么样。
 *
 * 硬约束：preview 绝不写盘 —— 只读目录/索引来推断。这样它可以在真正执行之前
 * 让用户"走一遍结果"，而不会产生任何副作用。
 */
export interface ActionPreview {
  /** 会发生的改动，一条一个路径。 */
  changes: PreviewChange[]
  /** 需要用户注意的后果（覆盖、丢最后一份副本…），人话。 */
  warnings: string[]
  /** 预演不出来时说明原因 —— 不能假装"没问题"。 */
  unavailable?: string
}

export interface ActionResult {
  ok: boolean
  message?: string
  /** Present when the action changed something the user can undo. */
  undo?: () => void
  data?: Record<string, unknown>
  /** True when the action had nothing to do. */
  skip?: boolean
  /** 实际结果和预演不一致时的说明（人话）。空 = 完全一致。 */
  divergence?: string[]
}

export interface ActionDef {
  id: string
  title: string
  risk: Risk
  /** Extra words the command palette matches on. */
  keywords?: string[]
  /** Where the action is offered in the UI. */
  surfaces?: Array<'menu' | 'context' | 'toolbar' | 'palette'>
  run: (args: Record<string, unknown>, ctx: WeaveContext) => Promise<ActionResult>
  /** Report whether the action can run right now, and why not. */
  fill?: (ctx: WeaveContext) => ActionState
  /** 这次调用的参数能不能安全执行；不通过时 why 是拒绝理由。 */
  validate?: (args: Record<string, unknown>, ctx: WeaveContext) => ActionValidation
  /** 执行后会长什么样。只读，不做任何写操作。 */
  preview?: (args: Record<string, unknown>, ctx: WeaveContext) => Promise<ActionPreview>
}

export class ActionRegistry {
  private readonly actions = new Map<string, ActionDef>()

  register(...defs: ActionDef[]): () => void {
    for (const def of defs) {
      if (this.actions.has(def.id)) {
        throw new Error(`duplicate action id: ${def.id}`)
      }
      this.actions.set(def.id, def)
    }
    return () => {
      for (const def of defs) this.actions.delete(def.id)
    }
  }

  get(id: string): ActionDef | undefined {
    return this.actions.get(id)
  }

  list(): ActionDef[] {
    return [...this.actions.values()]
  }

  /** Permission group for an action, derived from its risk class. */
  groupOf(id: string): string | undefined {
    const def = this.actions.get(id)
    return def ? groupOf(def.risk) : undefined
  }

  /**
   * Fuzzy-ish search used by the command palette and by `find_actions`.
   * Matches on id, title and keywords.
   */
  search(query: string): ActionDef[] {
    const text = query.trim().toLowerCase()
    if (!text) return this.list()
    const terms = text.split(/\s+/)
    return this.list()
      .map((def) => {
        const haystack = [def.id, def.title, ...(def.keywords ?? [])].join(' ').toLowerCase()
        const score = terms.reduce((acc, term) => {
          if (haystack.includes(term)) return acc + 2
          if (def.title.toLowerCase().includes(term)) return acc + 1
          return acc
        }, 0)
        return { def, score }
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.def)
  }
}

/* ---------------------------------------------------------------------------
 * 路径小工具
 *
 * 渲染进程没有 node:path。这里只做判断和比较所需的最少量规范化，不做真实解析：
 * 真正的路径解析与 allowlist 校验在 electron/fs-service.cjs。
 * ------------------------------------------------------------------------- */

const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]/
const UNC_ABSOLUTE = /^\\\\/

export function isAbsolutePath(value: string): boolean {
  return WINDOWS_ABSOLUTE.test(value) || UNC_ABSOLUTE.test(value) || value.startsWith('/')
}

/** 比较用的规范形：分隔符统一、去掉末尾分隔符、大小写不敏感（Windows 语义）。 */
function canonicalPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 父目录，**保留原路径的分隔符**。
 *
 * 不能用 core/location 的 parentPath：它把分隔符统一成 `/`，而 fs-service 返回的是
 * Windows 的 `\`。预演和执行拿到的路径字符串不一致，会让"成功"被误报成偏差。
 */
function parentDirOf(value: string): string {
  const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  return index <= 0 ? value : value.slice(0, index)
}

function isSamePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b)
}

/** child 是否就是 parent 或位于 parent 之下。 */
function isInside(parent: string, child: string): boolean {
  const base = canonicalPath(parent)
  const target = canonicalPath(child)
  return target === base || target.startsWith(`${base}/`)
}

const ILLEGAL_NAME = /[\\/:*?"<>|]/

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 逗号分隔不好读；用「」把名字括起来，警告里能一眼看出是哪个路径。 */
function quote(value: string): string {
  return `「${value}」`
}

/** 把参数里的路径数组规范化：去空白、去空项、按大小写不敏感去重。 */
function normalizedPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const paths: string[] = []
  for (const item of value) {
    const path = trimmedString(item)
    if (!path) continue
    const key = canonicalPath(path)
    if (seen.has(key)) continue
    seen.add(key)
    paths.push(path)
  }
  return paths
}

/** 一次调用实际作用在哪些路径上：显式参数优先，其次当前选中项。 */
function targetPaths(args: Record<string, unknown>, ctx: WeaveContext): string[] {
  const explicit = normalizedPaths(args.paths ?? args.path)
  return explicit.length ? explicit : normalizedPaths(ctx.selectedPaths)
}

/** 活动文件窗格的目录；活动窗格是网页时返回空串。 */
function activeDirectory(ctx: WeaveContext): string {
  const pane = ctx.panes.find((item) => item.id === ctx.activePaneId)
  if (pane?.kind === 'files' && pane.files?.path) return pane.files.path
  if (ctx.activeLocation.kind === 'file') return ctx.activeLocation.path
  return ''
}

interface DirectoryListing {
  ok: boolean
  entries: { name: string; path: string; type: string; size?: number }[]
  error?: string
}

/** 只读地列一个目录。失败是值，不是异常 —— preview 要把失败原因如实说出来。 */
async function readDirectory(dir: string): Promise<DirectoryListing> {
  try {
    const result = await listDirectory(dir)
    return { ok: result.ok, entries: result.entries ?? [], error: result.error }
  } catch (error) {
    return { ok: false, entries: [], error: errorMessage(error) }
  }
}

async function statTarget(path: string) {
  try {
    return await statEntry(path)
  } catch {
    return undefined
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function unavailable(reason: string): ActionPreview {
  return { changes: [], warnings: [], unavailable: reason }
}

/* ---------------------------------------------------------------------------
 * 预演：move / rename / delete / newFolder
 *
 * 这四个是真正动文件的操作，也是"用户只能选择相信或拒绝"最疼的地方。
 * 每个 preview 只调用 listDirectory / statEntry（只读 IPC），绝不写盘。
 * ------------------------------------------------------------------------- */

async function previewMove(args: Record<string, unknown>, ctx: WeaveContext): Promise<ActionPreview> {
  const paths = targetPaths(args, ctx)
  const dest = trimmedString(args.dest ?? args.to ?? args.folder)
  if (!paths.length) return unavailable('没有选中要移动的项，无法预演会移动什么。')
  if (!dest) return unavailable('还没有选择目标目录，无法预演文件会去到哪里。')

  const directory = await readDirectory(dest)
  if (!directory.ok) {
    return unavailable(`读不到目标目录 ${quote(dest)}：${directory.error ?? '未知原因'}`)
  }
  const existing = new Map(directory.entries.map((entry) => [entry.name.toLowerCase(), entry]))

  const changes: PreviewChange[] = []
  const warnings: string[] = []
  let unknownCount = 0

  for (const path of paths) {
    const entry = await statTarget(path)
    if (!entry) {
      unknownCount += 1
      warnings.push(`${quote(path)} 已经不在磁盘上，执行时这一项会失败。`)
      continue
    }
    if (entry.type === 'directory' && isInside(path, dest)) {
      warnings.push(`不能把文件夹 ${quote(basename(path))} 移动到它自己里面，这一项会被拒绝。`)
      continue
    }
    const name = basename(path)
    const target = joinPath(dest, name)
    const replaced = existing.get(name.toLowerCase())
    if (replaced && !isSamePath(replaced.path, path)) {
      changes.push({ kind: 'overwrite', path: target, size: entry.size, replacedSize: replaced.size })
      warnings.push(
        `目标目录已存在同名 ${quote(name)}，Weave 不会覆盖它：这一项执行时会被拒绝。先改名或清理目标再移动。`,
      )
    } else {
      changes.push({ kind: 'move', from: path, to: target })
    }
  }

  if (unknownCount && changes.length) {
    warnings.push('还有源文件在预演时已经不在了：执行会只完成其中一部分。')
  }
  return { changes, warnings }
}

async function previewRename(args: Record<string, unknown>, ctx: WeaveContext): Promise<ActionPreview> {
  const path = trimmedString(args.path)
  const name = trimmedString(args.name)
  if (!path) return unavailable('还没有指定要重命名的文件或文件夹。')
  if (!name) return unavailable('还没有给出新名称，无法预演改完叫什么。')

  const entry = await statTarget(path)
  if (!entry) return unavailable(`找不到 ${quote(path)}，它可能已经被移动或删除。`)
  if (ILLEGAL_NAME.test(name)) {
    return unavailable(`新名称包含非法字符（\\ / : * ? " < > |），无法预演。`)
  }

  const target = joinPath(parentDirOf(path), name)
  if (isSamePath(path, target)) {
    return { changes: [], warnings: ['新名称和原名相同，执行不会产生任何改动。'] }
  }

  const directory = await readDirectory(parentDirOf(path))
  if (!directory.ok) {
    return unavailable(`读不到 ${quote(parentDirOf(path))} 的目录内容：${directory.error ?? '未知原因'}`)
  }
  const replaced = directory.entries.find((item) => item.name.toLowerCase() === name.toLowerCase())
  if (replaced && !isSamePath(replaced.path, path)) {
    return {
      changes: [{ kind: 'overwrite', path: target, size: entry.size, replacedSize: replaced.size }],
      warnings: [
        `目标目录已存在同名 ${quote(name)}，Weave 不会覆盖它：重命名执行时会被拒绝。先改名或清理目标。`,
      ],
    }
  }
  return { changes: [{ kind: 'rename', from: path, to: target }], warnings: [] }
}

async function previewDelete(args: Record<string, unknown>, ctx: WeaveContext): Promise<ActionPreview> {
  const paths = targetPaths(args, ctx)
  if (!paths.length) return unavailable('没有选中要删除的项，无法预演会删除什么。')

  const changes: PreviewChange[] = []
  const warnings: string[] = []
  let folders = 0

  for (const path of paths) {
    const entry = await statTarget(path)
    if (!entry) {
      warnings.push(`${quote(path)} 已经不在磁盘上，执行时这一项会失败。`)
      continue
    }
    if (entry.type === 'directory') folders += 1
    changes.push({ kind: 'delete', path, size: entry.size })
  }

  if (changes.length) {
    warnings.push('删除只会移到系统回收站：Weave 里不能撤销，要去回收站还原。')
  }
  if (folders) {
    warnings.push(`${folders} 个文件夹会连同里面的内容一起移到回收站。`)
  }
  return { changes, warnings }
}

async function previewNewFolder(args: Record<string, unknown>, ctx: WeaveContext): Promise<ActionPreview> {
  const dir = trimmedString(args.dir) || activeDirectory(ctx)
  const name = trimmedString(args.name)
  if (!dir) return unavailable('不知道要在哪个目录里新建文件夹。')
  if (!name) return unavailable('还没有给出新文件夹的名称，无法预演会建出什么。')
  if (ILLEGAL_NAME.test(name)) return unavailable('名称包含非法字符（\\ / : * ? " < > |），无法预演。')

  const directory = await readDirectory(dir)
  if (!directory.ok) return unavailable(`读不到目录 ${quote(dir)}：${directory.error ?? '未知原因'}`)
  const target = joinPath(dir, name)
  const replaced = directory.entries.find((entry) => entry.name.toLowerCase() === name.toLowerCase())
  if (replaced) {
    return {
      changes: [{ kind: 'overwrite', path: target, replacedSize: replaced.size }],
      warnings: [`目标目录已存在同名 ${quote(name)}，Weave 不会覆盖它：新建执行时会被拒绝。`],
    }
  }
  return { changes: [{ kind: 'create', path: target }], warnings: [] }
}

/* ---------------------------------------------------------------------------
 * 校验：参数对不对、能不能安全执行
 *
 * 只校验"参数形态"与明显会失败的情况，不重复 preview 的推断（那是给用户看结果用的）。
 * UI 自己去问参数的动作（没有 args 的批量重命名对话框、移动时弹的目标输入框）在这里
 * 一律放行 —— 它们还没到能校验的时候，交回原来的界面流程。
 * ------------------------------------------------------------------------- */

function validateMove(args: Record<string, unknown>, ctx: WeaveContext): ActionValidation {
  // UI 路径：没有目标时由 actions 里的输入框询问，先把决定权交回界面。
  if (!args.dest && !args.to && !args.folder) return { enabled: true }
  const paths = targetPaths(args, ctx)
  const dest = trimmedString(args.dest ?? args.to ?? args.folder)
  if (!paths.length) return { enabled: false, why: '没有选中要移动的项。' }
  if (!dest) return { enabled: false, why: '没有给出目标目录。' }
  if (!isAbsolutePath(dest)) return { enabled: false, why: `目标目录必须是绝对路径：${dest}` }

  for (const path of paths) {
    if (!isAbsolutePath(path)) return { enabled: false, why: `要移动的项必须是绝对路径：${path}` }
    if (isSamePath(path, dest)) return { enabled: false, why: '源和目标就是同一个位置，移动没有意义。' }
    if (isInside(path, dest)) {
      return { enabled: false, why: `不能把文件夹 ${quote(basename(path))} 移动到它自己里面。` }
    }
    if (isSamePath(parentDirOf(path), dest)) {
      return { enabled: false, why: `${quote(basename(path))} 已经在目标目录里，不需要移动。` }
    }
  }
  return { enabled: true, normalized: { ...args, paths, dest } }
}

function validateRename(args: Record<string, unknown>): ActionValidation {
  const path = trimmedString(args.path)
  // UI 路径：没有参数时打开批量重命名对话框，不在这一层校验。
  if (!path) return { enabled: true }
  const name = trimmedString(args.name)
  if (!isAbsolutePath(path)) return { enabled: false, why: `要重命名的项必须是绝对路径：${path}` }
  if (!name) return { enabled: false, why: '新名称不能为空。' }
  if (ILLEGAL_NAME.test(name)) {
    return { enabled: false, why: '名称包含非法字符：\\ / : * ? " < > |' }
  }
  if (basename(path) === name) return { enabled: false, why: '新名称和原名相同，不需要重命名。' }
  return { enabled: true, normalized: { ...args, path, name } }
}

function validateDelete(args: Record<string, unknown>, ctx: WeaveContext): ActionValidation {
  const paths = targetPaths(args, ctx)
  if (!paths.length) return { enabled: false, why: '没有选中要删除的项。' }
  for (const path of paths) {
    if (!isAbsolutePath(path)) return { enabled: false, why: `要删除的项必须是绝对路径：${path}` }
  }
  return { enabled: true, normalized: { ...args, paths } }
}

function validateNewFolder(args: Record<string, unknown>, ctx: WeaveContext): ActionValidation {
  // UI 路径：没有名字时由输入框询问。
  if (!args.name) return { enabled: true }
  const dir = trimmedString(args.dir) || activeDirectory(ctx)
  const name = trimmedString(args.name)
  if (!dir) return { enabled: false, why: '不知道要在哪个目录里新建文件夹。' }
  if (!dir || !isAbsolutePath(dir)) return { enabled: false, why: `目录必须是绝对路径：${dir}` }
  if (!name) return { enabled: false, why: '新文件夹的名称不能为空。' }
  if (ILLEGAL_NAME.test(name)) {
    return { enabled: false, why: '名称包含非法字符：\\ / : * ? " < > |' }
  }
  return { enabled: true, normalized: { ...args, dir, name } }
}

/* ---------------------------------------------------------------------------
 * 实现表
 *
 * 契约提供身份，这里提供行为。没有特殊实现的动作走默认的 `apply`（由 App 分派），
 * 这样"每个动作都必须在某个 switch 里有分支"这条老规矩不变。
 * ------------------------------------------------------------------------- */

type ActionImplementation = {
  id: ActionId
  fill?: (ctx: WeaveContext) => ActionState
  validate?: (args: Record<string, unknown>, ctx: WeaveContext) => ActionValidation
  preview?: (args: Record<string, unknown>, ctx: WeaveContext) => Promise<ActionPreview>
}

/**
 * 实现表：哪些动作需要自己的 fill / validate / preview。
 *
 * 用「带 id 的条目列表」而不是散在 switch 里，是因为校验与预演必须跟着动作走：
 * 加一个文件操作时，漏写 preview 是一眼能看出来的缺项，而不是埋在执行分支里。
 */
const IMPLEMENTATIONS: ActionImplementation[] = [
  {
    id: 'pane.compare',
    // 对比需要左右两个文件窗格；只有一个窗格时不可用，并说明先分栏。
    fill: (ctx) =>
      ctx.panes.filter((pane) => pane.kind === 'files').length >= 2
        ? { enabled: true }
        : { enabled: false, why: '需要两个文件窗格，先分栏' },
  },
  { id: 'file.move', validate: validateMove, preview: previewMove },
  { id: 'file.rename', validate: validateRename, preview: previewRename },
  { id: 'file.delete', validate: validateDelete, preview: previewDelete },
  { id: 'file.newFolder', validate: validateNewFolder, preview: previewNewFolder },
]

const IMPLEMENTATION_BY_ID = new Map(IMPLEMENTATIONS.map((implementation) => [implementation.id, implementation]))

/**
 * Build the prototype's action table from the contract.
 *
 * `apply` receives the action's effect so the store stays the single owner of
 * state; actions describe intent, the store performs it.
 */
export function createActions(apply: (id: string, args: Record<string, unknown>) => Promise<ActionResult>): ActionDef[] {
  return ACTION_OPERATIONS.map((operation) => {
    const implementation = IMPLEMENTATION_BY_ID.get(operation.id)
    const def: ActionDef = {
      id: operation.id,
      title: operation.title,
      risk: operation.risk,
      keywords: operation.keywords,
      surfaces: operation.surfaces?.filter(isActionSurface),
      run: (args) => apply(operation.id, args),
    }
    if (implementation?.fill) def.fill = implementation.fill
    if (implementation?.validate) def.validate = implementation.validate
    if (implementation?.preview) def.preview = implementation.preview
    return def
  })
}

function isActionSurface(value: string): value is 'menu' | 'context' | 'toolbar' | 'palette' {
  return value !== 'mcp'
}

export function describeLocationForAction(location: Location): string {
  return location.kind === 'web' ? location.url : location.path
}
