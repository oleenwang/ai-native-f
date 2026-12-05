/**
 * Mock filesystem for the prototype.
 *
 * The shape mirrors what DSH's `workspaceFiles` service returns, so swapping in
 * the real service later is a transport change, not a model change.
 *
 * It is mutable so the prototype can demonstrate creating a `.url` from a
 * dropped link and moving entries between folders. Mutations live only in
 * memory and reset on reload.
 */

import type { FileEntry } from '../core/types'
import { joinPath } from '../core/location'

interface MockNode {
  name: string
  type: 'file' | 'directory' | 'other'
  size?: number
  modified?: number
  url?: string
  children?: MockNode[]
}

function file(name: string, size: number, daysAgo: number, url?: string): MockNode {
  return {
    name,
    type: url ? 'file' : 'file',
    size,
    modified: Date.now() - daysAgo * 86400000,
    ...(url ? { url } : {}),
  }
}

function dir(name: string, daysAgo: number, children: MockNode[]): MockNode {
  return { name, type: 'directory', modified: Date.now() - daysAgo * 86400000, children }
}

function seed(): MockNode[] {
  return [
    dir('素材', 2, [
      dir('品牌设计', 3, [file('logo.svg', 24800, 5), file('配色方案.md', 3120, 2)]),
      dir('城市夜景', 1, [file('night-01.jpg', 2_411_000, 1), file('night-02.jpg', 2_980_000, 1)]),
      file('说明.txt', 890, 4),
    ]),
    dir('项目A', 0, [
      file('README.md', 1820, 0),
      dir('data', 0, [
        file('plans.csv', 4096, 0),
        dir('example.com', 0, [file('plans.csv', 2048, 0), file('raw.html', 184320, 0)]),
      ]),
      file('example.url', 148, 6, 'https://example.com/'),
      file('产品文档.url', 152, 6, 'https://example.com/docs'),
    ]),
    dir('交付', 2, [file('周报.md', 5240, 2), file('报表.xlsx', 88420, 2)]),
    file('临时.txt', 120, 0),
  ]
}

const tree: MockNode[] = seed()

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

function findNode(path: string): MockNode | undefined {
  const normalized = normalize(path)
  const rootNorm = normalize(MOCK_ROOT)

  if (normalized === rootNorm || normalized === '/' || normalized === '') {
    return { name: 'Weave', type: 'directory', children: tree }
  }

  const relative = normalized.startsWith(rootNorm + '/')
    ? normalized.slice(rootNorm.length + 1)
    : normalized.replace(/^\/+/, '')

  const parts = relative.split('/').filter(Boolean)
  let level = tree
  let node: MockNode | undefined
  for (const part of parts) {
    node = level.find((item) => item.name === part)
    if (!node) return undefined
    if (node.children) level = node.children
  }
  return node
}

function findChildren(path: string): MockNode[] | undefined {
  return findNode(path)?.children
}

export function listDirectory(path: string): FileEntry[] {
  const node = findNode(path)
  const children = node?.children ?? []
  return children
    .map((child) => ({
      name: child.name,
      path: joinPath(path, child.name),
      type: child.type,
      size: child.size,
      modified: child.modified,
      url: child.url,
    }))
    .sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1
      if (b.type === 'directory' && a.type !== 'directory') return 1
      return a.name.localeCompare(b.name)
    })
}

export function statFile(path: string): FileEntry | undefined {
  const normalized = normalize(path)
  const index = normalized.lastIndexOf('/')
  const parent = index > 0 ? normalized.slice(0, index) : MOCK_ROOT
  const name = normalized.slice(index + 1)
  return listDirectory(parent).find((entry) => entry.name === name)
}

/** Create a `.url` shortcut inside `dirPath`. Returns the new entry path. */
export function createUrlShortcut(dirPath: string, url: string, nameHint?: string): string | undefined {
  const children = findChildren(dirPath)
  if (!children) return undefined

  let host = 'link'
  try {
    host = new URL(url).hostname
  } catch {
    /* keep fallback */
  }

  const base = (nameHint ?? host).replace(/[\\/:*?"<>|]/g, '_')
  let name = `${base}.url`
  let n = 2
  while (children.some((c) => c.name === name)) {
    name = `${base} (${n}).url`
    n += 1
  }

  const body = `[InternetShortcut]\nURL=${url}\n`
  children.push({
    name,
    type: 'file',
    size: new TextEncoder().encode(body).length,
    modified: Date.now(),
    url,
  })
  // Keep the same display order the listing uses.
  children.sort((a, b) => {
    if (a.type === 'directory' && b.type !== 'directory') return -1
    if (b.type === 'directory' && a.type !== 'directory') return 1
    return a.name.localeCompare(b.name)
  })
  return joinPath(dirPath, name)
}

/** Create a folder inside `dirPath`. */
export function createFolder(dirPath: string, name: string): string | undefined {
  const children = findChildren(dirPath)
  if (!children) return undefined
  if (children.some((c) => c.name === name)) return undefined
  children.push({ name, type: 'directory', modified: Date.now(), children: [] })
  return joinPath(dirPath, name)
}

/** Move an entry from one folder to another. */
export function moveEntry(fromPath: string, toDir: string): boolean {
  const fromNorm = normalize(fromPath)
  const index = fromNorm.lastIndexOf('/')
  const fromDir = index > 0 ? fromNorm.slice(0, index) : MOCK_ROOT
  const name = fromNorm.slice(index + 1)

  if (normalize(fromDir) === normalize(toDir)) return false
  // Refuse to move a folder into itself or its own descendant.
  if (normalize(toDir).startsWith(fromNorm + '/')) return false

  const source = findChildren(fromDir)
  const target = findChildren(toDir)
  if (!source || !target) return false
  if (target.some((c) => c.name === name)) return false

  const position = source.findIndex((c) => c.name === name)
  if (position < 0) return false

  const [node] = source.splice(position, 1)
  target.push(node)
  return true
}

/** Delete an entry (prototype: really removes it from the in-memory tree). */
export function deleteEntry(path: string): boolean {
  const normalized = normalize(path)
  const index = normalized.lastIndexOf('/')
  const parent = index > 0 ? normalized.slice(0, index) : MOCK_ROOT
  const name = normalized.slice(index + 1)
  const children = findChildren(parent)
  if (!children) return false
  const position = children.findIndex((c) => c.name === name)
  if (position < 0) return false
  children.splice(position, 1)
  return true
}

/** Reset the tree to its seed (used after mutating demos). */
export function resetMockFs(): void {
  tree.length = 0
  tree.push(...seed())
}

export const MOCK_ROOT = 'C:/Users/demo/Weave'
export const MOCK_TREE = tree
