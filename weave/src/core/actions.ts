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
 */

import type { Location, Risk, WeaveContext } from './types'
import { groupOf } from './permissions'

export interface ActionState {
  enabled: boolean
  /** Why the action is unavailable, shown in the palette and given to the model. */
  why?: string
}

export interface ActionResult {
  ok: boolean
  message?: string
  /** Present when the action changed something the user can undo. */
  undo?: () => void
  data?: Record<string, unknown>
  /** True when the action had nothing to do. */
  skip?: boolean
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

/**
 * Build the prototype's action table.
 *
 * `apply` receives the action's effect so the store stays the single owner of
 * state; actions describe intent, the store performs it.
 */
export function createActions(apply: (id: string, args: Record<string, unknown>) => Promise<ActionResult>): ActionDef[] {
  const ok = (message?: string): ActionResult => ({ ok: true, message })

  return [
    {
      id: 'nav.go',
      title: '转到',
      risk: 'read',
      surfaces: ['palette'],
      keywords: ['go', 'navigate', 'open', '跳转'],
      run: (args) => apply('nav.go', args),
    },
    {
      id: 'nav.back',
      title: '后退',
      risk: 'view',
      surfaces: ['menu', 'toolbar', 'palette'],
      keywords: ['back', '后退'],
      run: () => apply('nav.back', {}),
    },
    {
      id: 'nav.forward',
      title: '前进',
      risk: 'view',
      surfaces: ['menu', 'toolbar', 'palette'],
      keywords: ['forward', '前进'],
      run: () => apply('nav.forward', {}),
    },
    {
      id: 'tab.new',
      title: '新建标签页',
      risk: 'view',
      surfaces: ['menu', 'palette'],
      keywords: ['tab', 'new', '标签页', '新建'],
      run: () => apply('tab.new', {}),
    },
    {
      id: 'tab.close',
      title: '关闭标签页',
      risk: 'view',
      surfaces: ['palette'],
      keywords: ['tab', 'close', '标签页', '关闭'],
      run: (args) => apply('tab.close', args),
    },
    {
      id: 'tab.next',
      title: '下一个标签页',
      risk: 'view',
      surfaces: ['palette'],
      keywords: ['tab', 'next', '标签页'],
      run: () => apply('tab.next', {}),
    },
    {
      id: 'pane.split',
      title: '分栏',
      risk: 'view',
      surfaces: ['menu', 'palette'],
      keywords: ['split', '分栏', 'pane'],
      run: (args) => apply('pane.split', args),
    },
    {
      id: 'pane.close',
      title: '关闭窗格',
      risk: 'view',
      surfaces: ['context', 'palette'],
      keywords: ['close', '关闭'],
      run: (args) => apply('pane.close', args),
    },
    {
      id: 'pane.focus',
      title: '聚焦窗格',
      risk: 'view',
      surfaces: ['palette'],
      keywords: ['focus', '聚焦'],
      run: (args) => apply('pane.focus', args),
    },
    {
      id: 'pane.compare',
      title: '对比两个窗格的目录',
      risk: 'read',
      surfaces: ['menu', 'palette'],
      keywords: ['compare', 'diff', '对比', '差异', '目录对比'],
      // 对比需要左右两个文件窗格；只有一个窗格时不可用，并说明先分栏。
      fill: (ctx) =>
        ctx.panes.filter((pane) => pane.kind === 'files').length >= 2
          ? { enabled: true }
          : { enabled: false, why: '需要两个文件窗格，先分栏' },
      run: (args) => apply('pane.compare', args),
    },
    {
      id: 'file.open',
      title: '在窗格中打开',
      risk: 'view',
      surfaces: ['context', 'palette'],
      keywords: ['open', '打开', 'file'],
      run: (args) => apply('file.open', args),
    },
    {
      id: 'file.openWeb',
      title: '在窗格中打开网站',
      risk: 'view',
      surfaces: ['context', 'palette'],
      keywords: ['website', 'url', '网站', '网页'],
      run: (args) => apply('file.openWeb', args),
    },
    {
      id: 'web.open',
      title: '打开网站',
      risk: 'view',
      surfaces: ['palette'],
      keywords: ['web', 'site', '网站', 'url'],
      run: (args) => apply('web.open', args),
    },
    {
      id: 'web.fill',
      title: '填写网页表单',
      risk: 'view',
      surfaces: ['palette'],
      keywords: ['fill', 'form', '填写', '表单'],
      run: (args) => apply('web.fill', args),
    },
    {
      id: 'web.submit',
      title: '提交网页表单',
      risk: 'submit',
      surfaces: ['palette'],
      keywords: ['submit', 'form', '提交', '表单', '支付'],
      run: (args) => apply('web.submit', args),
    },
    {
      id: 'app.settings',
      title: '打开设置',
      risk: 'view',
      surfaces: ['palette'],
      keywords: ['settings', '设置', '偏好', '快捷键'],
      run: () => apply('app.settings', {}),
    },
    {
      id: 'app.activity',
      title: '打开活动面板（撤销 / AI 审计）',
      risk: 'view',
      surfaces: ['menu', 'palette'],
      keywords: ['activity', '活动', '审计', 'audit', '撤销', 'undo', '历史'],
      run: () => apply('app.activity', {}),
    },
    {
      id: 'web.reload',
      title: '刷新网页',
      risk: 'view',
      surfaces: ['menu', 'toolbar', 'palette'],
      keywords: ['reload', 'refresh', '刷新'],
      run: () => apply('web.reload', {}),
    },
    {
      id: 'bookmark.add',
      title: '添加到快速访问',
      risk: 'organize',
      surfaces: ['menu', 'context', 'palette'],
      keywords: ['bookmark', 'favorite', '收藏', '快速访问'],
      run: (args) => apply('bookmark.add', args),
    },
    {
      id: 'edit.undo',
      title: '撤销',
      risk: 'organize',
      surfaces: ['menu', 'palette'],
      // 真正执行在 App.tsx：撤销要读当前文件夹的 undo.log，动作表只描述意图。
      keywords: ['undo', '撤销', '回退', '撤销上一步', 'ctrl+z'],
      run: () => apply('edit.undo', {}),
    },
    {
      id: 'file.newFolder',
      title: '新建文件夹',
      risk: 'create',
      surfaces: ['menu', 'context', 'palette'],
      keywords: ['new folder', 'mkdir', '新建文件夹'],
      run: (args) => apply('file.newFolder', args),
    },
    {
      id: 'file.rename',
      title: '批量重命名',
      risk: 'move',
      surfaces: ['context', 'palette'],
      keywords: ['rename', '重命名'],
      run: (args) => apply('file.rename', args),
    },
    {
      id: 'file.move',
      title: '移动到',
      risk: 'move',
      surfaces: ['context', 'palette'],
      keywords: ['move', '移动'],
      run: (args) => apply('file.move', args),
    },
    {
      id: 'file.delete',
      title: '移到回收站',
      risk: 'delete',
      surfaces: ['context', 'palette'],
      keywords: ['delete', '删除', '回收站'],
      run: (args) => apply('file.delete', args),
    },
    {
      id: 'assistant.toggle',
      title: '显示/隐藏助手面板',
      risk: 'view',
      surfaces: ['menu', 'palette'],
      keywords: ['assistant', 'dsh', 'ai', '助手'],
      run: () => apply('assistant.toggle', {}),
    },
    {
      id: 'assistant.dock',
      title: '改变助手面板停靠位置',
      risk: 'organize',
      surfaces: ['palette'],
      keywords: ['dock', '停靠', 'panel'],
      run: (args) => apply('assistant.dock', args),
    },
    {
      id: 'assistant.send',
      title: '向 DSH 发送消息',
      risk: 'view',
      surfaces: ['palette'],
      keywords: ['send', '发送', 'ask', 'chat'],
      run: (args) => apply('assistant.send', args),
    },
  ]
}

export function describeLocationForAction(location: Location): string {
  return location.kind === 'web' ? location.url : location.path
}
