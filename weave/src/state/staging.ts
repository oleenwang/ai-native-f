/**
 * Staging area.
 *
 * A clipboard that holds *references*, not contents: dropping a file here says
 * "remember this, I will decide where it goes later". Two operations are
 * meaningful — copy and move — and the choice is part of the item, because the
 * user made it when they dropped the file.
 *
 * Deliberately NOT persisted: an entry that outlived a restart could point at a
 * file that no longer exists, and the user would have no way to trust it. The
 * tag store persists instead (see state/tags.ts), because labels are durable
 * facts while a staging list is a moment in a workflow.
 */

import { basename } from '../core/location'
import { copyEntries, isElectron, moveEntries } from '../core/fs-bridge'
import { moveEntry } from '../mock/fs'

/** What pasting an item should do to the file on disk. */
export type StagingOp = 'copy' | 'move'

export interface StagingItem {
  path: string
  name: string
  op: StagingOp
}

/** One drop of a hundred files is already a lot; beyond this the list is noise. */
export const STAGING_LIMIT = 50

export interface PasteResult {
  ok: boolean
  copied: number
  moved: number
  failed: number
  /** Items still waiting: a failed paste keeps its entries instead of losing them. */
  remaining: StagingItem[]
  message: string
}

/** Build one staging item, deriving the display name from the path. */
export function makeStagingItem(path: string, op: StagingOp = 'copy'): StagingItem {
  return { path, name: basename(path) || path, op: op === 'move' ? 'move' : 'copy' }
}

/**
 * Add incoming items, keeping one entry per path.
 *
 * A second drop of the same file refreshes its operation rather than appending
 * a duplicate: the last intent the user expressed is the one that counts.
 */
export function addStaged(current: StagingItem[], incoming: StagingItem[]): StagingItem[] {
  const next = [...current]
  for (const item of incoming) {
    if (!item.path) continue
    const at = next.findIndex((existing) => existing.path === item.path)
    if (at >= 0) next[at] = item
    else next.push(item)
  }
  return next.slice(0, STAGING_LIMIT)
}

/** Remove one path. Unknown paths are a no-op. */
export function removeStaged(current: StagingItem[], path: string): StagingItem[] {
  return current.filter((item) => item.path !== path)
}

/**
 * Paste the staged items into `targetDir`.
 *
 * In Electron this is a real copy/move. In the browser prototype the mock tree
 * can move an entry but has no copy primitive, so copies are reported as
 * unsupported instead of silently pretending to have happened — the same
 * honesty rule the rest of fs-bridge follows.
 */
export async function pasteStaged(items: StagingItem[], targetDir: string): Promise<PasteResult> {
  const copies = items.filter((item) => item.op === 'copy')
  const moves = items.filter((item) => item.op === 'move')
  const failed: StagingItem[] = []
  let copied = 0
  let moved = 0

  if (!targetDir) {
    return {
      ok: false,
      copied: 0,
      moved: 0,
      failed: items.length,
      remaining: items,
      message: '当前窗格不是文件夹',
    }
  }

  if (isElectron()) {
    if (copies.length) {
      const result = await copyEntries(copies.map((item) => item.path), targetDir)
      if (result.ok) copied = result.copied?.length ?? copies.length
      else failed.push(...copies)
    }
    if (moves.length) {
      const result = await moveEntries(moves.map((item) => item.path), targetDir)
      if (result.ok) moved = result.moved?.length ?? moves.length
      else failed.push(...moves)
    }
  } else {
    // Browser prototype: move works on the in-memory tree, copy does not exist.
    for (const item of moves) {
      if (moveEntry(item.path, targetDir)) moved += 1
      else failed.push(item)
    }
    failed.push(...copies)
  }

  const parts: string[] = []
  if (copied) parts.push(`已复制 ${copied} 项`)
  if (moved) parts.push(`已移动 ${moved} 项`)
  const failedCount = failed.length
  if (failedCount && copied + moved === 0 && !isElectron()) {
    parts.push('浏览器原型不复制文件，移动已生效')
  } else if (failedCount) {
    parts.push(`${failedCount} 项未能处理`)
  }

  return {
    ok: failedCount === 0,
    copied,
    moved,
    failed: failedCount,
    remaining: failed,
    message: parts.join(' · ') || '没有可粘贴的项',
  }
}
