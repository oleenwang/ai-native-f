/**
 * 工具栏自定义：用户把常用命令固定到顶栏，可以排序、可以加分隔线。
 *
 * Pulse 的描述：
 *   "工具栏按习惯摆放：固定常用命令和程序，调整顺序、加入分隔线；
 *    支持自定义快捷键与右键菜单偏好。"
 *
 * 做的是其中最有用的一半：**固定命令 + 排序 + 分隔线**。
 * （自定义快捷键和右键菜单偏好是另一件事，牵扯到全局输入绑定，代价大得多。）
 *
 * 关键设计：**用户固定的是动作 id，不是界面元素**。
 * 动作 id 来自动作表 —— 也就是菜单、右键、快捷键、AI 用的同一张表。
 * 所以固定下来的命令永远和它在本来的位置表现一致，不会出现"两套实现"。
 */

export interface ToolbarItem {
  /** 动作 id（来自契约）。'---' 是分隔线。 */
  id: string
}

export interface ToolbarState {
  /** 顺序即数组顺序。 */
  items: ToolbarItem[]
}

export const TOOLBAR_STORAGE_KEY = 'weave.toolbar.v1'
const VERSION = 1

/** 分隔线的 id。 */
export const SEPARATOR = '---'

export function defaultToolbarState(): ToolbarState {
  return {
    items: [
      { id: 'file.newFolder' },
      { id: 'file.rename' },
      { id: 'file.delete' },
      { id: SEPARATOR },
      { id: 'edit.undo' },
      { id: 'assistant.toggle' },
      { id: 'app.activity' },
    ],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function loadToolbarState(): ToolbarState | null {
  if (typeof localStorage === 'undefined') return null
  const raw = localStorage.getItem(TOOLBAR_STORAGE_KEY)
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || Number(parsed.version) !== VERSION) return null
  const data = parsed.data
  if (!isRecord(data) || !Array.isArray(data.items)) return null

  const items: ToolbarItem[] = []
  for (const item of data.items) {
    if (!isRecord(item)) continue
    const id = typeof item.id === 'string' ? item.id : ''
    if (!id) continue
    if (!items.some((existing) => existing.id === id)) items.push({ id })
  }
  return { items }
}

export function saveToolbarState(state: ToolbarState): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(TOOLBAR_STORAGE_KEY, JSON.stringify({ version: VERSION, data: state }))
  } catch {
    /* 存不下就算了：工具栏配置是锦上添花 */
  }
}

/**
 * 收拾一遍顺序：去掉重复、去掉不存在的动作。
 *
 * 为什么要有这一步：动作可能被删掉（契约改了），或用户装了插件又卸了。
 * 那时工具栏上会留着一个点不动的死按钮 —— 用户按了没反应，
 * 还不知道为什么。**直接不显示它**比显示一个坏掉的按钮好。
 */
export function normalizeItems(items: ToolbarItem[], available: Set<string>): ToolbarItem[] {
  const seen = new Set<string>()
  const result: ToolbarItem[] = []
  let lastWasSeparator = false

  for (const item of items) {
    const id = item.id
    if (id === SEPARATOR) {
      // 分隔线不能开头、不能连续、不能在结尾
      if (result.length === 0 || lastWasSeparator) continue
      lastWasSeparator = true
      result.push({ id })
      continue
    }
    if (!available.has(id)) continue
    if (seen.has(id)) continue
    seen.add(id)
    lastWasSeparator = false
    result.push({ id })
  }

  // 结尾的分隔线没有意义
  while (result.length && result[result.length - 1].id === SEPARATOR) result.pop()

  return result
}

/** 移动一项（上移/下移）。已经在边界就原样返回。 */
export function moveItem(items: ToolbarItem[], from: number, to: number): ToolbarItem[] {
  if (from === to) return items
  if (from < 0 || from >= items.length) return items
  if (to < 0 || to >= items.length) return items
  const next = [...items]
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  return next
}

/** 加一个分隔线到某个位置。 */
export function insertSeparator(items: ToolbarItem[], at: number): ToolbarItem[] {
  const next = [...items]
  next.splice(Math.max(0, Math.min(at, next.length)), 0, { id: SEPARATOR })
  return next
}

/** 删掉一项。 */
export function removeItem(items: ToolbarItem[], at: number): ToolbarItem[] {
  if (at < 0 || at >= items.length) return items
  return items.filter((_, index) => index !== at)
}

/** 加一个命令。已在列表里就不重复加。 */
export function addItem(items: ToolbarItem[], id: string): ToolbarItem[] {
  if (items.some((item) => item.id === id)) return items
  return [...items, { id }]
}
