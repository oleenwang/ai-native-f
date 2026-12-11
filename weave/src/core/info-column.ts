// 详情视图的「信息」列：图片尺寸、拍摄参数、视频时长等。
//
// Pulse 的做法是"配合图片尺寸、拍摄时间、音乐或视频信息列查找素材"。
//
// 为什么单独一个模块：
//   1. 读元信息**不便宜**（要解析文件头），所以必须缓存，否则滚动列表时
//      每一行都读一遍
//   2. 只在打开信息列时才读 —— 默认关着，用不上的功能不该有代价
//   3. 失败要能说清楚为什么（而不是显示空白），但**不能因此拖垮整列**

import { loadImageInfo, type ImageInfo } from './fs-bridge'

/** path -> 摘要字符串。缓存住，避免重复解析。 */
const cache = new Map<string, string>()

/** 正在读的文件，避免同一文件并发读两次。 */
const pending = new Map<string, Promise<string>>()

/** 缓存上限：超过就清掉最老的一半（简单的 LRU 近似）。 */
const MAX_CACHE = 500

function remember(path: string, summary: string): void {
  if (cache.size >= MAX_CACHE) {
    const keys = [...cache.keys()].slice(0, Math.floor(MAX_CACHE / 2))
    for (const key of keys) cache.delete(key)
  }
  cache.set(path, summary)
}

/**
 * 取一个文件的「信息」摘要。
 *
 * 返回空串表示"没有可显示的信息"（比如文本文件）；返回 null 表示还在读。
 * 读失败会返回一段说明（比如"读不到元信息"），而不是空串 —— 空串会让人
 * 以为"这个文件没有信息"，其实是读失败。
 */
export async function infoSummary(path: string): Promise<string | null> {
  const cached = cache.get(path)
  if (cached !== undefined) return cached

  const inFlight = pending.get(path)
  if (inFlight) return inFlight

  const work = (async () => {
    try {
      const info: ImageInfo = await loadImageInfo(path)
      const summary = summarize(info)
      remember(path, summary)
      return summary
    } catch (error) {
      const summary = `读不到信息（${String((error as Error)?.message ?? error)}）`
      remember(path, summary)
      return summary
    } finally {
      pending.delete(path)
    }
  })()

  pending.set(path, work)
  return work
}

/** 把 ImageInfo 压成一行能读的摘要。 */
export function summarize(info: ImageInfo): string {
  if (!info?.ok) {
    return info?.reason === 'unavailable' ? '' : (info?.error ?? '读不到信息')
  }

  const parts: string[] = []

  if (info.width && info.height) parts.push(`${info.width}×${info.height}`)
  if (info.format) parts.push(info.format)

  const exif = info.exif
  if (exif) {
    const shot: string[] = []
    if (exif.iso) shot.push(`ISO ${exif.iso}`)
    if (exif.fNumber) shot.push(`f/${exif.fNumber}`)
    if (exif.exposureTime) shot.push(`${exif.exposureTime}s`)
    if (exif.focalLength) shot.push(`${exif.focalLength}mm`)
    if (shot.length) parts.push(shot.join(' · '))
  }

  // 主进程给的现成摘要最完整，优先用它
  if (info.summary) return info.summary
  return parts.join(' · ')
}

/** 清缓存（文件变了要重读）。 */
export function invalidate(path: string): void {
  cache.delete(path)
}

export function clearInfoCache(): void {
  cache.clear()
}
