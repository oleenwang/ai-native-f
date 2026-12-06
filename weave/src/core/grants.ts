/**
 * 授权（grant）。
 *
 * 原来的模型只有两个状态：分组开 / 分组关。`files`（移动、重命名、删除）默认
 * 关着且不允许"总是允许"，于是 AI 每做一个动作就弹一次确认卡。那不是 AI-Native，
 * 那是把 AI 当危险品 —— 而且确认疲劳会让人闭眼点"同意"，反而更不安全。
 *
 * 这里把"逐次确认"换成"按范围授权"：用户可以给某个文件夹、某个分组、一段有效期
 * 的授权，授权期内 AI 自由行动。风险由另外两件事兜住 —— 确认卡上写清要做什么、
 * 以及每次操作都进审计日志。
 *
 * 设计约束：
 * - 授权是**数据**，不是散落的 if：一条 grant 就是一行，能显示、能撤销、能过期。
 * - 过期时间用绝对时间戳，不用"剩余秒数"，否则持久化之后含义会漂。
 * - 路径比较按 Windows 语义（大小写不敏感、反斜杠归一），否则同一条授权会
 *   因为 `D:\a` 与 `d:/a` 匹配不上而失效。
 */

import type { PermissionGroup } from './types'

export type GrantScope = 'folder' | 'global'

export interface Grant {
  id: string
  /** 这条授权覆盖哪个权限分组。 */
  group: PermissionGroup
  scope: GrantScope
  /** scope === 'folder' 时的目录；scope === 'global' 时为空。 */
  folder?: string
  /** 绝对时间戳；null 表示不过期。 */
  expiresAt: number | null
  createdAt: number
  /** 展示用的一句话，例如「AI 整理 项目A 目录」。 */
  note?: string
}

export const GRANTS_STORAGE_KEY = 'weave.grants.v1'
export const GRANTS_VERSION = 1

/** 30 分钟，确认卡上「这个文件夹，30 分钟」用的就是这个。 */
export const THIRTY_MINUTES = 30 * 60 * 1000

/**
 * 把路径归一成可比较的形式。
 *
 * Windows 上 `D:\a\b` 与 `d:/a/b` 是同一个位置，所以统一成小写 + 正斜杠 + 去尾斜杠。
 * 这一步不做的话，授权会莫名其妙不生效。
 */
export function normalizePath(input: string): string {
  return input
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/** `path` 是否在 `folder` 之内（含 folder 本身）。 */
export function isInside(path: string, folder: string): boolean {
  const p = normalizePath(path)
  const f = normalizePath(folder)
  if (!f) return true
  if (p === f) return true
  return p.startsWith(`${f}/`)
}

/** 这条授权此刻是否覆盖 (group, path)。 */
export function grantMatches(
  grant: Grant,
  group: PermissionGroup,
  targetPath: string | undefined,
  now: number,
): boolean {
  if (grant.group !== group) return false
  if (grant.expiresAt !== null && grant.expiresAt <= now) return false
  if (grant.scope === 'global') return true
  if (!grant.folder) return false
  // 没有路径上下文时，目录级授权不生效：宁可再问一次，也不要越权。
  if (!targetPath) return false
  return isInside(targetPath, grant.folder)
}

/** 过滤掉已过期的授权。 */
export function activeGrants(grants: readonly Grant[], now: number): Grant[] {
  return grants.filter((grant) => grant.expiresAt === null || grant.expiresAt > now)
}

export function makeGrantId(): string {
  return `grant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 从持久化数据里恢复授权。
 *
 * 逐字段校验、坏数据整体丢弃 —— 和 persist.ts 一致：一份坏掉的授权表比没有更危险。
 */
export function sanitizeGrants(raw: unknown): Grant[] {
  if (!Array.isArray(raw)) return []
  const out: Grant[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const group = record.group
    const scope = record.scope
    if (typeof record.id !== 'string' || !record.id) continue
    if (typeof group !== 'string') continue
    if (scope !== 'folder' && scope !== 'global') continue
    const createdAt = Number(record.createdAt)
    if (!Number.isFinite(createdAt)) continue
    const expiresAt =
      record.expiresAt === null || record.expiresAt === undefined
        ? null
        : Number(record.expiresAt)
    if (expiresAt !== null && !Number.isFinite(expiresAt)) continue
    const folder = typeof record.folder === 'string' ? record.folder : undefined
    if (scope === 'folder' && !folder) continue
    out.push({
      id: record.id,
      group: group as PermissionGroup,
      scope,
      ...(folder ? { folder } : {}),
      expiresAt,
      createdAt,
      ...(typeof record.note === 'string' ? { note: record.note } : {}),
    })
  }
  return out
}

/** 把授权描述成一句人话，确认卡和设置页共用。 */
export function describeGrant(grant: Grant): string {
  const where = grant.scope === 'global' ? '任何位置' : (grant.folder ?? '未知目录')
  if (grant.expiresAt === null) return `${where} · 一直允许`
  const minutes = Math.max(1, Math.round((grant.expiresAt - Date.now()) / 60000))
  if (minutes <= 1) return `${where} · 即将过期`
  if (minutes >= 60) {
    const hours = Math.round(minutes / 60)
    return `${where} · 还剩 ${hours} 小时`
  }
  return `${where} · 还剩 ${minutes} 分钟`
}

/**
 * 从 localStorage 读授权（启动时用）。
 *
 * 单独抽出来是因为初始 state 是在模块级构造的，拿不到 store 实例。
 */
export function loadGrantsFromStorage(): Grant[] {
  try {
    const raw = localStorage.getItem(GRANTS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (parsed?.version !== GRANTS_VERSION) return []
    return activeGrants(sanitizeGrants(parsed?.data?.grants), Date.now())
  } catch {
    return []
  }
}