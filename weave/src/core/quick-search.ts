// 全局快速搜索：搜三类东西，命中不同就做不同的事。
//
// Pulse 的描述：
//   "全局快速搜索：启用后按 Alt+Space 或连按两次 Ctrl 呼出，
//    查找文件、常用目录和开始菜单应用；可预览、多选、复制和加入暂存盘。"
//   "快速搜索中按 Shift+Enter，将关键词、范围和筛选一起带入主界面，
//    不必重新搜索。"
//
// 这里做三件事里最要紧的：
//   1. 一个覆盖层面板（不打断当前工作）
//   2. 三类结果统一排序（收藏目录 / 文件 / 应用）
//   3. Shift+Enter 把关键词与范围带进主窗格（不重新搜一遍）
//
// 纯逻辑都在这个模块里，便于单独测。

import { matchesQuery } from './pinyin.ts'

export type QuickHitKind = 'bookmark' | 'file' | 'app'

export interface QuickHit {
  kind: QuickHitKind
  /** 展示名 */
  title: string
  /** 副标题（路径 / 说明） */
  subtitle?: string
  /** 可打开的定位 */
  target: string
  /** 应用类结果的启动命令 */
  command?: string
  /** 排序用：越小越靠前 */
  weight: number
}

export interface QuickSearchOptions {
  /** 收藏夹（来自 store） */
  bookmarks?: Array<{ id: string; label: string; location: { kind: string; path?: string; url?: string } }>
  /** 已索引的文件命中 */
  files?: Array<{ path: string; name: string; directory?: string }>
  /** 开始菜单应用 */
  apps?: Array<{ name: string; command: string; icon?: string }>
  /** 限制条数 */
  limit?: number
}

/**
 * 排序与过滤。
 *
 * 顺序：收藏目录 → 应用 → 文件。
 * 理由：收藏目录是用户**明确标记过**的（最高意图），应用是**启动意图**，
 * 文件是"可能是它但不确定"。Pulse 也是这个优先级。
 */
export function search(query: string, options: QuickSearchOptions = {}): QuickHit[] {
  const text = String(query ?? '').trim()
  const limit = options.limit ?? 20
  const hits: QuickHit[] = []

  for (const bookmark of options.bookmarks ?? []) {
    const location = bookmark.location
    const target = location.path ?? location.url ?? ''
    if (!target) continue
    if (text && !matchesQuery(bookmark.label, text) && !matchesQuery(target, text)) continue
    hits.push({
      kind: 'bookmark',
      title: bookmark.label,
      subtitle: target,
      target,
      weight: 0,
    })
  }

  for (const app of options.apps ?? []) {
    if (text && !matchesQuery(app.name, text)) continue
    hits.push({
      kind: 'app',
      title: app.name,
      subtitle: app.command,
      target: app.command,
      command: app.command,
      weight: 1,
    })
  }

  for (const file of options.files ?? []) {
    if (text && !matchesQuery(file.name, text) && !matchesQuery(file.path, text)) continue
    hits.push({
      kind: 'file',
      title: file.name,
      subtitle: file.directory ?? file.path,
      target: file.path,
      weight: 2,
    })
  }

  // 同一目标只留一条（收藏和文件可能指向同一个目录）
  const seen = new Set<string>()
  const unique = hits.filter((hit) => {
    const key = `${hit.kind}:${hit.target}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  unique.sort((a, b) => a.weight - b.weight || a.title.localeCompare(b.title))
  return unique.slice(0, limit)
}

/** 结果分组，用于面板里加小标题。 */
export function groupHits(hits: QuickHit[]): Array<{ kind: QuickHitKind; label: string; hits: QuickHit[] }> {
  const labels: Record<QuickHitKind, string> = {
    bookmark: '常用目录',
    app: '应用',
    file: '文件',
  }
  const order: QuickHitKind[] = ['bookmark', 'app', 'file']
  return order
    .map((kind) => ({ kind, label: labels[kind], hits: hits.filter((hit) => hit.kind === kind) }))
    .filter((group) => group.hits.length > 0)
}
