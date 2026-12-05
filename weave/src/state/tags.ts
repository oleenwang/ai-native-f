/**
 * Tags.
 *
 * A tag is a small, user-owned label: `{ id, name, color, createdAt }`. The
 * only bridge between a tag and the filesystem is the path -> tag-id map, so
 * tagging never touches a file and a moved file simply loses its label.
 *
 * Persistence follows state/persist.ts on purpose:
 *   - a versioned envelope (`{ version, data }`) under its own storage key, so
 *     tags can evolve without invalidating the layout blob;
 *   - every field is checked explicitly;
 *   - a blob that fails validation is discarded *as a whole*. Half-applied
 *     state is worse than no state: the UI must start from the defaults rather
 *     than from a tag whose colour is `undefined`.
 */

export interface Tag {
  id: string
  name: string
  /** Data, not a theme token: a tag keeps its hue in both themes. */
  color: string
  createdAt: number
}

export interface TagState {
  tags: Tag[]
  /** Absolute path -> tag ids. Paths are keys, so a rename orphans the label. */
  assignments: Record<string, string[]>
}

export const TAGS_STORAGE_KEY = 'weave.tags.v1'
const VERSION = 1

/**
 * Colours offered to new tags.
 *
 * They are chosen to read on both the dark and the light surface, which is why
 * they live here as plain hex rather than as `var(--wg-*)` tokens: a user's tag
 * is not the theme's accent.
 */
export const TAG_COLORS = ['#4c8dff', '#3fb950', '#d29922', '#f85149', '#a371f7', '#39c5cf']

/** The starter set, so the sidebar's tag group is never empty on first run. */
export const DEFAULT_TAGS: readonly Tag[] = [
  { id: 'tag-important', name: '重要', color: '#f85149', createdAt: 0 },
  { id: 'tag-later', name: '待整理', color: '#d29922', createdAt: 0 },
  { id: 'tag-archive', name: '归档', color: '#4c8dff', createdAt: 0 },
]

/** A copy of the defaults, so callers can mutate what they were given. */
export function defaultTagState(): TagState {
  return { tags: DEFAULT_TAGS.map((tag) => ({ ...tag })), assignments: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isTag(value: unknown): value is Tag {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || value.id === '') return false
  if (typeof value.name !== 'string' || value.name === '') return false
  if (typeof value.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(value.color)) return false
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return false
  return true
}

/**
 * Validate the path -> tag-id map.
 *
 * Unknown tag ids are dropped (they can only come from a deleted tag or a
 * hand-edited blob); a malformed container discards the whole store.
 */
function normalizeAssignments(value: unknown, knownIds: Set<string>): Record<string, string[]> | null {
  if (value === undefined) return {}
  if (!isRecord(value)) return null

  const out: Record<string, string[]> = {}
  for (const [path, ids] of Object.entries(value)) {
    if (!path || !Array.isArray(ids)) return null
    if (!ids.every((id) => typeof id === 'string')) return null
    const kept = Array.from(new Set(ids)).filter((id) => knownIds.has(id))
    if (kept.length) out[path] = kept
  }
  return out
}

/** Read the tag store, returning null when absent, stale or unusable. */
export function loadTagState(): TagState | null {
  let raw
  try {
    raw = localStorage.getItem(TAGS_STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }

  if (!isRecord(parsed)) return null
  if (parsed.version !== VERSION) return null
  const data = parsed.data
  if (!isRecord(data)) return null
  if (!Array.isArray(data.tags) || !data.tags.every(isTag)) return null

  const tags = data.tags as Tag[]
  const knownIds = new Set(tags.map((tag) => tag.id))
  // Duplicate ids would make the assignment map ambiguous.
  if (knownIds.size !== tags.length) return null

  const assignments = normalizeAssignments(data.assignments, knownIds)
  if (!assignments) return null

  return { tags, assignments }
}

/** Write the tag store. Failures are ignored: a full quota must not break the UI. */
export function saveTagState(state: TagState): void {
  try {
    localStorage.setItem(TAGS_STORAGE_KEY, JSON.stringify({ version: VERSION, data: state }))
  } catch {
    /* storage unavailable or full: keep running with in-memory state */
  }
}

let tagCounter = 0

/** Build a tag with a stable, collision-free id. */
export function makeTag(name: string, color?: string): Tag {
  tagCounter += 1
  return {
    id: `tag-${Date.now().toString(36)}-${tagCounter}`,
    name: name.trim() || '新标签',
    color: color ?? TAG_COLORS[tagCounter % TAG_COLORS.length],
    createdAt: Date.now(),
  }
}

/** The storage key this module owns, for tests and diagnostics. */
export const TAGS_KEY = TAGS_STORAGE_KEY
