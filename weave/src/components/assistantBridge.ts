/**
 * Bridge between the assistant panel and the assistant provider.
 *
 * Kept separate so the panel does not need to know whether the provider is
 * the mock, a real DSH MCP client, or any other MCP server.
 *
 * The browser tools do more than render a card: `browser.fetch` drives the
 * visible web pane, so the user watches the agent use the same browser they
 * can take over. That is the point of the fusion, not a side effect.
 */

import { store } from '../state/store'
import { MockAssistantProvider } from '../mock/assistant'
import type { AssistantEvent, ToolCall } from '../core/types'

const provider = new MockAssistantProvider()
void provider.connect()

/** Route a browser tool call into the visible panes. */
function driveBrowser(tool: ToolCall): void {
  const args = tool.args ?? {}
  const url = typeof args.url === 'string' ? args.url : undefined

  switch (tool.name) {
    case 'browser.fetch': {
      if (!url) return
      // Prefer an existing web pane so the agent and the user share it.
      const webPane = store.getSnapshot().panes.find((p) => p.kind === 'web')
      if (webPane) store.openWeb(url, webPane.id)
      else store.openWeb(url)
      store.showToast(`DSH 正在浏览 ${url}`)
      break
    }
    case 'browser.to_table':
    case 'browser.extract':
      // Scrolling/selection feedback for tools that act on the open page.
      store.showToast(`DSH 正在提取页面内容（${tool.name}）`)
      break
    case 'browser.save': {
      store.showToast(`DSH 已把结果落盘（${String(args.as ?? 'file')}）`)
      break
    }
    default:
      break
  }
}

export const assistantBridge = {
  async send(text: string, replyId: string): Promise<void> {
    let acc = ''
    for await (const event of provider.send(text) as AsyncIterable<AssistantEvent>) {
      if (event.type === 'text') {
        acc += event.text
        store.updateMessage(replyId, { text: acc })
      } else if (event.type === 'tool' && event.tool) {
        const existing = store.getSnapshot().messages.find((m) => m.id === replyId)
        const tools = existing?.tools ?? []
        const index = tools.findIndex((t) => t.id === event.tool!.id)

        if (index >= 0) {
          const next = [...tools]
          next[index] = event.tool!
          store.updateMessage(replyId, { tools: next })
        } else {
          store.updateMessage(replyId, { tools: [...tools, event.tool!] })
        }

        // Only act once the call is accepted, not while it is still pending.
        if (event.tool.status === 'running') driveBrowser(event.tool)
      } else if (event.type === 'artifact' && event.artifact) {
        const existing = store.getSnapshot().messages.find((m) => m.id === replyId)
        store.updateMessage(replyId, {
          artifacts: [...(existing?.artifacts ?? []), event.artifact!],
        })
      } else if (event.type === 'error') {
        store.updateMessage(replyId, { text: event.error ?? '出错' })
      }
    }
  },
}
