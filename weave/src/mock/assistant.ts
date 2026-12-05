/**
 * Mock assistant provider.
 *
 * Stands in for the DSH MCP client so the prototype can demonstrate the
 * conversation shape: streamed text, tool-call cards, and artifacts that open
 * directly in Weave. The real provider implements the same interface.
 */

import type { AssistantEvent, Artifact, ToolCall } from '../core/types'

export interface AssistantProvider {
  id: string
  name: string
  connect(): Promise<void>
  disconnect(): Promise<void>
  send(text: string): AsyncIterable<AssistantEvent>
  capabilities(): { tools: boolean; artifacts: boolean; streaming: boolean }
}

const SCRIPT: Record<string, { reply: string; tools: ToolCall[]; artifacts: Artifact[] }> = {
  default: {
    reply:
      '我先抓取目标页面，再把套餐列表抽成表格落盘。文件会出现在「项目A/data」下面，你可以在文件窗格里直接打开。',
    tools: [
      {
        id: 't1',
        name: 'browser.fetch',
        status: 'ok',
        summary: '200 · 找到 12 个套餐',
        args: { url: 'https://example.com/' },
      },
      {
        id: 't2',
        name: 'browser.to_table',
        status: 'ok',
        summary: '提取 12 行 × 4 列',
        args: { selector: '.plans' },
      },
      {
        id: 't3',
        name: 'browser.save',
        status: 'ok',
        summary: '→ data/example.com/plans.csv',
        args: { as: 'csv' },
      },
    ],
    artifacts: [
      {
        id: 'a1',
        path: 'C:/Users/demo/Weave/项目A/data/example.com/plans.csv',
        kind: 'dataset',
        rows: 12,
        note: '12 个套餐',
      },
    ],
  },
}

export class MockAssistantProvider implements AssistantProvider {
  id = 'mock'
  name = 'DSH'

  private connected = false

  async connect(): Promise<void> {
    this.connected = true
  }

  async disconnect(): Promise<void> {
    this.connected = false
  }

  capabilities() {
    return { tools: true, artifacts: true, streaming: true }
  }

  async *send(text: string): AsyncIterable<AssistantEvent> {
    if (!this.connected) {
      yield { type: 'error', error: '助手尚未连接。' }
      return
    }

    const script = SCRIPT.default
    const reply = text.includes('套餐') || text.includes('csv') || text.includes('抓取')
      ? script.reply
      : '收到。我会用文件窗格和网站窗格配合完成，需要看页面时会打开网站窗格，抓下来的内容会落盘成文件。'

    // Stream the reply in small chunks so the UI shows progressive text.
    for (const chunk of reply.match(/[^，。；\n]+[，。；]?/g) ?? []) {
      await new Promise((resolve) => setTimeout(resolve, 90))
      yield { type: 'text', text: chunk }
    }

    for (const tool of script.tools) {
      await new Promise((resolve) => setTimeout(resolve, 260))
      yield { type: 'tool', tool: { ...tool, status: 'running' } }
      await new Promise((resolve) => setTimeout(resolve, 420))
      yield { type: 'tool', tool: { ...tool, status: tool.status } }
    }

    for (const artifact of script.artifacts) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      yield { type: 'artifact', artifact }
    }

    yield { type: 'done' }
  }
}
