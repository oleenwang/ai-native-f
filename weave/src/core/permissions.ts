/**
 * Permission model.
 *
 * Risk classes and permission groups follow the reference implementation's
 * six-group scheme, extended with two groups the reference does not need
 * because it has no browser: `web` (site access) and `submit` (writes).
 *
 * The mapping is deliberately data, not scattered conditionals: every action
 * declares a risk, and the risk decides which group it lands in, which decides
 * whether it runs, asks, or is refused.
 */

import type { PermissionGroup, Risk } from './types'

/* PermissionGroup 定义在 types.ts，但用它的组件多半是从这里 import 的 ——
 * 在这里 re-export 一下，省得每个组件写两行。 */
export type { PermissionGroup }
import { grantMatches, type Grant } from './grants'

export const RISK_GROUP: Record<Risk, PermissionGroup> = {
  read: 'view',
  view: 'view',
  organize: 'organize',
  create: 'create',
  move: 'files',
  delete: 'files',
  permanent_delete: 'files',
  system: 'external',
  external: 'external',
  // Submitting a web form commits something to a remote system; it belongs with
  // the money-and-irreversible group, not with ordinary file moves.
  submit: 'submit',
  user_only: 'locked',
}

export interface GroupSpec {
  id: PermissionGroup
  label: string
  description: string
  /** Whether the group is allowed out of the box. */
  enabledByDefault: boolean
  /** Whether the user may grant a blanket "always allow" for this group. */
  allowAlwaysAllow: boolean
  /** Whether the action shows a plan card before running. */
  showsPlan: boolean
}

export const GROUPS: GroupSpec[] = [
  {
    id: 'view',
    label: '查看与界面',
    description: '切换窗格和标签页、视图、排序、选择。只改变显示，不动文件。',
    enabledByDefault: true,
    allowAlwaysAllow: true,
    showsPlan: false,
  },
  {
    id: 'organize',
    label: '整理 Weave',
    description: 'Weave 自己的数据：书签、工作区、面板停靠、设置。',
    enabledByDefault: false,
    allowAlwaysAllow: true,
    showsPlan: false,
  },
  {
    id: 'create',
    label: '新建',
    description: '新建文件夹、新建文件、导出。',
    enabledByDefault: true,
    allowAlwaysAllow: true,
    showsPlan: false,
  },
  {
    id: 'files',
    label: '移动、重命名和删除',
    description: '复制、移动、重命名、移到回收站、永久删除。',
    enabledByDefault: false,
    allowAlwaysAllow: false,
    showsPlan: true,
  },
  {
    id: 'external',
    label: 'Weave 之外的效果',
    description: '打开外部程序、Shell 右键菜单、Git 推送、影响系统设置。',
    enabledByDefault: false,
    allowAlwaysAllow: false,
    showsPlan: false,
  },
  {
    id: 'locked',
    label: '只能你自己做',
    description: '需要你本人操作，例如解锁 BitLocker、修改助手权限。AI 永远不能做。',
    enabledByDefault: false,
    allowAlwaysAllow: false,
    showsPlan: false,
  },
  {
    id: 'web',
    label: '网站访问',
    description: '访问网站、读取页面。首次访问新域名时会询问。',
    enabledByDefault: true,
    allowAlwaysAllow: true,
    showsPlan: false,
  },
  {
    id: 'submit',
    label: '提交与支付',
    description: '提交表单、支付、下单、发布。涉及资金或不可逆操作。',
    enabledByDefault: false,
    allowAlwaysAllow: false,
    showsPlan: true,
  },
]

export function groupOf(risk: Risk): PermissionGroup {
  return RISK_GROUP[risk]
}

export function groupSpec(id: PermissionGroup): GroupSpec {
  const spec = GROUPS.find((g) => g.id === id)
  if (!spec) throw new Error(`unknown permission group: ${id}`)
  return spec
}

/** Groups the user may switch on and off. `locked` is not switchable. */
export const TOGGLEABLE_GROUPS = GROUPS.filter((g) => g.id !== 'locked')

export type PermissionState = Record<PermissionGroup, boolean>

export function defaultPermissions(): PermissionState {
  const state = {} as PermissionState
  for (const group of GROUPS) {
    state[group.id] = group.enabledByDefault
  }
  return state
}

export type PermissionOutcome =
  | { kind: 'allow' }
  | { kind: 'ask'; group: PermissionGroup; reason: string }
  | { kind: 'refuse'; group: PermissionGroup; reason: string }

/**
 * Decide whether an action may run.
 *
 * `asked` records domains the user has already approved, so a site does not
 * prompt twice.
 */
export function checkPermission(
  risk: Risk,
  permissions: PermissionState,
  context: { domain?: string; approvedDomains?: string[]; path?: string; grants?: readonly Grant[] } = {},
): PermissionOutcome {
  const group = groupOf(risk)

  if (group === 'locked') {
    return {
      kind: 'refuse',
      group,
      reason: '这个操作只能由你本人完成，AI 不能代劳。',
    }
  }

  if (group === 'web') {
    const domain = context.domain
    if (domain && context.approvedDomains?.includes(domain)) {
      return { kind: 'allow' }
    }
    // Read-only browsing stays open by default; only a new domain prompts.
    if (!permissions.web) {
      return {
        kind: 'ask',
        group,
        reason: domain
          ? `首次访问 ${domain} 需要你的许可。`
          : '访问网站需要你的许可。',
      }
    }
    return { kind: 'allow' }
  }

  // 授权先于组开关：用户给过「这个文件夹 30 分钟」之后，就不该再逐次弹卡。
  // 这才是 AI-Native 的部分 —— 授权期内 AI 自由行动，风险由确认卡写明范围
  // 和审计日志兜住。
  const now = Date.now()
  for (const grant of context.grants ?? []) {
    if (grantMatches(grant, group, context.path, now)) return { kind: 'allow' }
  }

  if (permissions[group]) return { kind: 'allow' }

  const spec = groupSpec(group)
  if (group === 'create') {
    return {
      kind: 'ask',
      group,
      reason: '新建文件会改变磁盘内容，执行前请确认。',
    }
  }
  return {
    kind: 'ask',
    group,
    reason: `「${spec.label}」分组当前未开启。你可以随时在「设置 → 权限」中开启。`,
  }
}
