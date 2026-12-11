/**
 * 别名：给文件或文件夹起一个更好记的名字，**真实路径不变**。
 *
 * Pulse 的描述：
 *   "按 Shift+F2 给文件或文件夹起别名，同时保留原名。项目代号、长路径可以
 *    显示为更容易记忆的名称；复制路径或拖给其他应用时仍使用真实路径，
 *    不破坏工程引用。地址栏还支持「别名\子目录」导航。"
 *
 * 和标签的差别：
 *   - 标签是"多个文件可以打同一个标签"，别名是"**一个路径一个别名**"
 *   - 标签是集合语义，别名是映射语义
 *
 * 关键约束：**别名只影响显示与导航，不影响任何真实操作**。
 * 复制路径、拖拽、打开、删除 —— 拿到的永远是真路径。
 * 这正是 Pulse 说的"不破坏工程引用"。
 *
 * 持久化照 state/persist.ts 的规矩：带版本信封、逐字段校验、
 * 坏数据整块丢弃（半套状态比没有状态更糟）。
 */

export interface AliasState {
  /** 真实绝对路径 -> 别名 */
  aliases: Record<string, string>
}

export const ALIASES_STORAGE_KEY = 'weave.aliases.v1'
const VERSION = 1

export function defaultAliasState(): AliasState {
  return { aliases: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 别名能不能用。
 *
 * 拒绝的理由要具体，用户才知道怎么改：
 *   - 空：没输入
 *   - 路径分隔符：会跟导航语法打架（"别名\子目录"）
 *   - 非法字符：Windows 文件名规则（虽然别名不落盘，但用户会拿去建目录）
 *   - 太长：Windows 路径限制
 */
export function validateAlias(alias: string): { ok: true } | { ok: false; reason: string } {
  const text = String(alias ?? '').trim()
  if (!text) return { ok: false, reason: '别名不能为空' }
  if (text.length > 80) return { ok: false, reason: '别名太长了（最多 80 个字符）' }
  if (/[\\/:*?"<>|]/.test(text)) {
    return { ok: false, reason: '别名不能包含 \\ / : * ? " < > | 这些字符' }
  }
  if (text === '.' || text === '..') return { ok: false, reason: '别名不能是 . 或 ..' }
  return { ok: true }
}

/** 读回：坏数据整块丢弃，不做"部分恢复"。 */
export function loadAliasState(): AliasState | null {
  if (typeof localStorage === 'undefined') return null
  const raw = localStorage.getItem(ALIASES_STORAGE_KEY)
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || Number(parsed.version) !== VERSION) return null
  const data = parsed.data
  if (!isRecord(data)) return null
  const source = data.aliases
  if (!isRecord(source)) return null

  const aliases: Record<string, string> = {}
  for (const [path, alias] of Object.entries(source)) {
    if (typeof path !== 'string' || typeof alias !== 'string') continue
    if (!validateAlias(alias).ok) continue
    aliases[path] = alias
  }
  return { aliases }
}

export function saveAliasState(state: AliasState): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(ALIASES_STORAGE_KEY, JSON.stringify({ version: VERSION, data: state }))
  } catch {
    /* 存不下就算了：别名是锦上添花，不该让应用起不来 */
  }
}

/** 给路径起别名。已有别名会被替换。 */
export function setAlias(state: AliasState, path: string, alias: string): AliasState {
  const check = validateAlias(alias)
  if (!check.ok) return state
  const trimmed = String(alias).trim()
  if (state.aliases[path] === trimmed) return state
  return { aliases: { ...state.aliases, [path]: trimmed } }
}

/** 取消别名。 */
export function clearAlias(state: AliasState, path: string): AliasState {
  if (!(path in state.aliases)) return state
  const next = { ...state.aliases }
  delete next[path]
  return { aliases: next }
}

/** 取某个路径的别名。没有就是 null —— 调用方据此显示真名。 */
export function aliasOf(state: AliasState, path: string): string | null {
  return state.aliases[path] ?? null
}

/**
 * 反查：别名 -> 真实路径。
 *
 * 用来支持「别名\子目录」这种导航：先按别名找到根，再拼子目录。
 * 一个别名对多个路径时取第一个（并由调用方决定要不要提示）。
 */
export function pathOfAlias(state: AliasState, alias: string): string | null {
  const needle = String(alias ?? '').trim().toLowerCase()
  if (!needle) return null
  for (const [path, name] of Object.entries(state.aliases)) {
    if (name.toLowerCase() === needle) return path
  }
  return null
}

/**
 * 解析可能带别名的路径：`别名\子目录` -> 真实根 + 子目录。
 *
 * 找不到别名时原样返回 —— 用户可能输入的就是真路径的一部分。
 */
export function resolveAliasPath(state: AliasState, input: string): string | null {
  const text = String(input ?? '').trim()
  if (!text) return null
  const root = pathOfAlias(state, text)
  if (root) return root

  const separator = text.indexOf('\\')
  if (separator <= 0) return null
  const aliasPart = text.slice(0, separator)
  const rest = text.slice(separator + 1)
  const aliasRoot = pathOfAlias(state, aliasPart)
  if (!aliasRoot) return null
  return `${aliasRoot}\\${rest}`
}

/**
 * 显示用：路径有别名就显示别名，否则显示原路径的最后一段。
 *
 * 只影响**显示**，不影响任何真实操作 —— 这是别名的全部意义。
 */
export function displayName(state: AliasState, path: string, fallback: string): string {
  return aliasOf(state, path) ?? fallback
}
