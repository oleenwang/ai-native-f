/**
 * 操作契约的运行时胶水。
 *
 * 两个职责：
 *
 * 1. 把"确认卡要展示的预演快照"接到 PendingConfirm 上。快照必须在请求授权之前算好、
 *    并且就是用户看到的那一份 —— 执行后拿它比对实际结果，才叫"如实报告偏差"。
 *    用模块扩展而不是改 state/store.ts：store 只负责把请求字段原样放到 pendingConfirm
 *    上（`{ ...request, id, resolve }`），多一个 preview 字段就够了，不必让 store 知道
 *    预演是什么。
 *
 * 2. 预演与执行结果的一致性比对。偏差不是失败：操作可能已经成功，但和用户看到的
 *    不是一回事，必须说出来。
 */

import type { ActionPreview, ActionResult, PreviewChange } from './actions'

declare module '../state/store' {
  interface PendingConfirm {
    /** 确认卡上展示的预演快照；执行后用它比对实际结果（ActionResult.divergence）。 */
    preview?: ActionPreview
  }
}

/** 确认卡最多逐条列多少改动；超过的部分显示「还有 N 条」。 */
export const PREVIEW_LIMIT = 20

function quote(value: string): string {
  return `「${value}」`
}

/** 把字节数说人话。太大/太小的边界不追求精确，追求一眼看懂。 */
export function formatSize(size?: number): string {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '大小未知'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/** 一条改动的人话描述，确认卡和偏差报告共用。 */
export function describeChange(change: PreviewChange): string {
  switch (change.kind) {
    case 'create':
      return `新建 ${change.path}`
    case 'delete':
      return `移到回收站 ${change.path}${change.size === undefined ? '' : `（${formatSize(change.size)}）`}`
    case 'move':
      return `${change.from} → ${change.to}`
    case 'rename':
      return `${change.from} → ${change.to}`
    case 'overwrite':
      return `覆盖 ${change.path}${change.replacedSize === undefined ? '' : `（原有 ${formatSize(change.replacedSize)}）`}`
    default:
      return JSON.stringify(change)
  }
}

/**
 * 比较用的路径键：分隔符、末尾斜杠和大小写都归一。
 *
 * 预演用的是调用方传来的路径字符串，执行结果来自 fs-service 的 path.resolve；
 * 两边可能一个用 `/` 一个用 `\`。不归一就会把"成功"误报成偏差。
 */
function keyPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 比对的键：kind + 路径。size 只是提示信息，不算"发生了不同的改动"。 */
function changeKey(change: PreviewChange): string {
  switch (change.kind) {
    case 'create':
      return `create|${keyPath(change.path)}`
    case 'delete':
      return `delete|${keyPath(change.path)}`
    case 'move':
      return `move|${keyPath(change.from)}|${keyPath(change.to)}`
    case 'rename':
      return `rename|${keyPath(change.from)}|${keyPath(change.to)}`
    case 'overwrite':
      return `overwrite|${keyPath(change.path)}`
    default:
      return JSON.stringify(change)
  }
}

/**
 * 实际结果与预演的偏差。
 *
 * 返回空数组 = 和用户看到的完全一致（或者本来就没有预演可对，例如预演不可用）。
 * 每条都是能直接念给用户听的一句话。
 */
export function divergenceOf(preview: ActionPreview | undefined, result: ActionResult): string[] {
  // 预演不可用时没有承诺可比：不要拿"无法预演"去报偏差，那是噪音。
  if (!preview || preview.unavailable) return []

  const actual = Array.isArray(result.data?.changes) ? (result.data.changes as PreviewChange[]) : []
  const expectedKeys = new Set(preview.changes.map(changeKey))
  const actualKeys = new Set(actual.map(changeKey))
  const missing = preview.changes.filter((change) => !actualKeys.has(changeKey(change)))
  const extra = actual.filter((change) => !expectedKeys.has(changeKey(change)))

  const divergence: string[] = []
  if (!result.ok) {
    const counts =
      preview.changes.length > 0
        ? `（预演列了 ${preview.changes.length} 项改动，实际完成 ${actual.length} 项）`
        : ''
    divergence.push(`执行失败：${result.message ?? '未知原因'}${counts}`)
  }
  if (missing.length) {
    const shown = missing.slice(0, 3).map(describeChange).join('；')
    divergence.push(
      `预演里的 ${missing.length} 项没有发生：${shown}${missing.length > 3 ? ` 等 ${missing.length} 项` : ''}`,
    )
  }
  if (extra.length) {
    const shown = extra.slice(0, 3).map(describeChange).join('；')
    divergence.push(
      `出现了预演里没有的 ${extra.length} 项改动：${shown}${extra.length > 3 ? ` 等 ${extra.length} 项` : ''}`,
    )
  }
  return divergence
}

/** 预演为空清单但有警告时，确认卡要说的一句话（不能显示"没有改动"）。 */
export function emptyChangesNote(preview: ActionPreview): string {
  if (preview.warnings.length) return '预演未能列出逐条改动，原因见下方警告。'
  return '预演结果：这项操作不会产生改动。'
}

export { quote as quotePath }
