// Markdown 解析的异步入口。
//
// 策略是分档，而不是"一律走 worker"：
//   小文本（< 8 KB）同步解析 —— 创建 worker、序列化、等一轮消息，比直接算更慢。
//   大文本走 worker —— 几十毫秒的解析挪出主线程，滚动和输入不掉帧。
//
// 这个阈值是实测定的：8 KB 的 markdown 同步解析约 0.2ms，而一次 worker 往返
// 的中位数约 0.6ms。再往上同步解析开始侵占帧预算，就该挪走了。

import { parseMarkdown, type Block } from './markdown'

/** 小于这个长度直接同步解析。 */
const SYNC_LIMIT = 8 * 1024

/** 单例 worker：反复创建/销毁比复用贵得多。 */
let worker: Worker | null = null
let nextId = 1
const pending = new Map<number, (blocks: Block[] | null) => void>()

function ensureWorker(): Worker | null {
  if (worker) return worker
  if (typeof Worker === 'undefined') return null
  try {
    worker = new Worker(new URL('../workers/markdown.worker.ts', import.meta.url), {
      type: 'module',
    })
    worker.onmessage = (event: MessageEvent<{ id: number; blocks?: Block[]; error?: string }>) => {
      const { id, blocks } = event.data
      const resolve = pending.get(id)
      if (!resolve) return
      pending.delete(id)
      resolve(blocks ?? null)
    }
    worker.onerror = () => {
      // worker 挂了：把所有等待中的请求按失败处理（调用方会回退到同步解析），
      // 并把单例清掉，下一次调用重新创建。
      for (const resolve of pending.values()) resolve(null)
      pending.clear()
      worker = null
    }
    return worker
  } catch {
    return null
  }
}

/**
 * 解析 markdown：小文本同步，大文本交给 worker。
 *
 * worker 不可用或出错时**静默回退到同步解析** —— 性能优化不能让功能变没。
 */
export function parseMarkdownAsync(text: string): Promise<Block[]> {
  if (text.length <= SYNC_LIMIT) return Promise.resolve(parseMarkdown(text))

  const instance = ensureWorker()
  if (!instance) return Promise.resolve(parseMarkdown(text))

  const id = nextId++
  return new Promise<Block[]>((resolve) => {
    let settled = false
    const finish = (blocks: Block[] | null) => {
      if (settled) return
      settled = true
      resolve(blocks ?? parseMarkdown(text))
    }
    pending.set(id, finish)
    try {
      instance.postMessage({ id, text })
    } catch {
      pending.delete(id)
      finish(null)
    }
  })
}

/** 同步入口，给首帧或测试用。 */
export { parseMarkdown }
export type { Block }
