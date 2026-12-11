/**
 * Keyboard shortcuts as data.
 *
 * Bindings used to live in a chain of `if` statements, which makes it impossible
 * to list them for the user or to notice that two of them collide. As a table
 * they can be shown in settings, checked for conflicts, and matched uniformly.
 *
 * The `when` field is part of the contract: a shortcut marked `not-typing` must
 * not fire while the user is in an input, or typing "w" in a rename box would
 * close a tab.
 */

export interface ShortcutBinding {
  /** Action id from the shared action table. */
  id: string
  /** Human-readable combination, e.g. `Ctrl+T`. */
  combo: string
  label: string
  when: 'always' | 'not-typing'
}

export const SHORTCUTS: ShortcutBinding[] = [
  { id: 'palette.open', combo: 'Ctrl+Shift+K', label: '打开命令面板', when: 'always' },
  { id: 'dialog.close', combo: 'Escape', label: '关闭当前弹层', when: 'always' },
  { id: 'app.settings', combo: 'Ctrl+,', label: '打开设置', when: 'always' },

  { id: 'tab.new', combo: 'Ctrl+T', label: '新建标签页', when: 'not-typing' },
  { id: 'tab.close', combo: 'Ctrl+W', label: '关闭当前标签页', when: 'not-typing' },
  // Ctrl+Tab belongs to pane mode (it was there first); tabs cycle on PageDown.
  { id: 'tab.next', combo: 'Ctrl+PageDown', label: '切换到下一个标签页', when: 'not-typing' },

  { id: 'pane.toggleMode', combo: 'Ctrl+Tab', label: '在文件夹与网站之间切换', when: 'not-typing' },

  { id: 'nav.back', combo: 'Ctrl+←', label: '后退', when: 'not-typing' },
  { id: 'nav.forward', combo: 'Ctrl+→', label: '前进', when: 'not-typing' },
  { id: 'nav.up', combo: 'Alt+↑', label: '上一级目录', when: 'not-typing' },

  { id: 'file.rename', combo: 'F2', label: '重命名', when: 'not-typing' },
  /* 别名：只改显示名，真实路径不变（不会破坏工程里的引用）。 */
  { id: 'file.alias', combo: 'Shift+F2', label: '给文件起别名', when: 'not-typing' },
  { id: 'file.delete', combo: 'Delete', label: '移到回收站', when: 'not-typing' },
  { id: 'file.newFolder', combo: 'Ctrl+Shift+N', label: '新建文件夹', when: 'not-typing' },

  { id: 'edit.undo', combo: 'Ctrl+Z', label: '撤销上一次文件操作', when: 'not-typing' },

  /* 目录内过滤（支持拼音）。和整盘搜索分开：Ctrl+F 是"在当前文件夹里找"，
   * 不用等磁盘扫完，输完就出结果。 */
  { id: 'file.filter', combo: 'Ctrl+F', label: '在当前目录内过滤（含拼音）', when: 'not-typing' },

  /* Alt+Space：全局快速搜索。Pulse 用它（也支持连按两次 Ctrl）。 */
  { id: 'quick.open', combo: 'Alt+Space', label: '全局快速搜索（文件 / 常用目录 / 应用）', when: 'always' },

  { id: 'assistant.toggle', combo: 'Ctrl+J', label: '显示/隐藏助手面板', when: 'not-typing' },
  { id: 'web.reload', combo: 'Ctrl+R', label: '刷新当前网页', when: 'not-typing' },
]

/** Two shortcuts collide when the same combo maps to different actions. */
export function findConflicts(bindings: ShortcutBinding[] = SHORTCUTS): { combo: string; ids: string[] }[] {
  const byCombo = new Map<string, string[]>()
  for (const binding of bindings) {
    const key = binding.combo.toLowerCase()
    byCombo.set(key, [...(byCombo.get(key) ?? []), binding.id])
  }
  return [...byCombo.entries()]
    .filter(([, ids]) => new Set(ids).size > 1)
    .map(([combo, ids]) => ({ combo, ids }))
}

/**
 * 方向键在快捷键表里写的是箭头字符（`Ctrl+←`），而 KeyboardEvent.key 给的是
 * `ArrowLeft`。不做这层映射的话，所有涉及方向键的绑定**永远匹配不上** ——
 * 后退 / 前进 / 上一级三个快捷键就是这样一直没生效的，而且不会报错，
 * 按下去只是"没反应"。
 */
const ARROW_GLYPHS: Record<string, string> = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
}

/** Normalise a keyboard event to the same shape as `combo`. */
export function comboOf(event: KeyboardEvent): string {
  const parts: string[] = []
  if (event.ctrlKey || event.metaKey) parts.push('Ctrl')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')

  const key = event.key
  if (key === ' ') parts.push('Space')
  else if (ARROW_GLYPHS[key]) parts.push(ARROW_GLYPHS[key])
  else if (key.length === 1) parts.push(key.toUpperCase())
  else parts.push(key.charAt(0).toUpperCase() + key.slice(1))

  return parts.join('+')
}

export interface MatchContext {
  typing: boolean
}

/** Find the binding for an event, honouring its `when` clause. */
export function matchShortcut(event: KeyboardEvent, context: MatchContext): ShortcutBinding | undefined {
  const combo = comboOf(event).toLowerCase()
  return SHORTCUTS.find((binding) => {
    if (binding.combo.toLowerCase() !== combo) return false
    if (binding.when === 'not-typing' && context.typing) return false
    return true
  })
}
