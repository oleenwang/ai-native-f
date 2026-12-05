/**
 * Filesystem bridge.
 *
 * One async API for both runtimes:
 *   - Electron: real disk, over the preload IPC channels
 *   - browser:  the in-memory mock, so the prototype stays runnable standalone
 *
 * Always async so components have a single code path.
 */

import type { FileEntry } from './types'
import { listDirectory as mockList, MOCK_ROOT } from '../mock/fs'

interface WeaveFsBridge {
  roots(): Promise<string[]>
  list(path: string): Promise<{ ok: boolean; path: string; entries: FileEntry[]; error?: string }>
  stat(path: string): Promise<{ ok: boolean; entry?: FileEntry; error?: string }>
  read(path: string, limit?: number): Promise<{ ok: boolean; text?: string; size?: number; error?: string }>
}

declare global {
  interface Window {
    weave?: {
      runtime: { platform: string; isElectron: boolean; versions: Record<string, string> }
      fs: WeaveFsBridge
    }
  }
}

export function isElectron(): boolean {
  return Boolean(window.weave?.runtime?.isElectron && window.weave?.fs)
}

/** Root the UI opens on: the mock tree in a browser, the home directory in Electron. */
export async function defaultRoot(): Promise<string> {
  if (!isElectron()) return MOCK_ROOT
  const roots = await window.weave!.fs.roots()
  return roots.find((r) => /Users|home/i.test(r)) ?? roots[0] ?? MOCK_ROOT
}

export interface ListResult {
  ok: boolean
  path: string
  entries: FileEntry[]
  error?: string
  /** True when the data came from the mock, so the UI can say so. */
  mocked: boolean
}

export async function listDirectory(path: string): Promise<ListResult> {
  if (!isElectron()) {
    return { ok: true, path, entries: mockList(path), mocked: true }
  }
  const result = await window.weave!.fs.list(path)
  return { ok: result.ok, path: result.path, entries: result.entries ?? [], error: result.error, mocked: false }
}

export async function statEntry(path: string): Promise<FileEntry | undefined> {
  if (!isElectron()) {
    // The mock has no random-access stat; look the entry up in its parent.
    const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    const parent = index > 0 ? path.slice(0, index) : MOCK_ROOT
    const name = path.slice(index + 1)
    return mockList(parent).find((entry) => entry.name === name)
  }
  const result = await window.weave!.fs.stat(path)
  return result.ok ? result.entry : undefined
}

export async function readTextFile(
  path: string,
): Promise<{ ok: boolean; text?: string; size?: number; error?: string }> {
  if (!isElectron()) {
    return { ok: false, error: '浏览器原型不读取真实文件' }
  }
  return window.weave!.fs.read(path)
}

/** Suggested starting folders for the navigation tree. */
export async function browseRoots(): Promise<{ label: string; path: string }[]> {
  if (!isElectron()) {
    return [
      { label: '项目A', path: `${MOCK_ROOT}/项目A` },
      { label: '素材', path: `${MOCK_ROOT}/素材` },
    ]
  }
  const roots = await window.weave!.fs.roots()
  return roots.map((root) => {
    const trimmed = root.replace(/[\\/]+$/, '')
    const label = trimmed.split(/[\\/]/).pop() || root
    return { label, path: root }
  })
}
