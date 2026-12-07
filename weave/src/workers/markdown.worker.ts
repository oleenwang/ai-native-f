// markdown 解析 worker。
//
// 为什么要有它：Markdown 解析是纯 CPU 的字符串处理，文件一大（几百 KB 的文档、
// 或者内容视图里同时预览很多个文件）就会在渲染线程上跑几十毫秒，这期间滚动
// 掉帧、输入卡顿。放到 worker 里，主线程只等结果。
//
// 注意：这里**不打日志**、不碰 DOM、不引 React —— worker 里多一个依赖就多一份
// 启动开销，而这个模块的全部工作就是"字符串进、块数组出"。

import { parseMarkdown, type Block } from '../core/markdown'

interface ParseRequest {
  id: number
  text: string
}

self.onmessage = (event: MessageEvent<ParseRequest>) => {
  const { id, text } = event.data
  try {
    const blocks = parseMarkdown(text)
    ;(self as unknown as Worker).postMessage({ id, blocks })
  } catch (error) {
    // 解析失败要能让调用方回退到主线程同步解析，而不是永远等下去。
    ;(self as unknown as Worker).postMessage({
      id,
      error: String((error as Error)?.message ?? error),
    })
  }
}

export type { Block }
