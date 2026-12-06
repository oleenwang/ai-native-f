/**
 * Assistant providers.
 *
 * The assistant panel is a host, not a product. Weave does not assume which AI
 * the user runs — DSH, WorkBuddy, Qoder, Claude Desktop, Cursor, or a homegrown
 * agent all attach the same way:
 *
 *   embed     show the assistant's own web UI inside the panel (any URL)
 *   external  no embed; the user drives it from their own client over MCP,
 *             and Weave shows what it is doing
 *   mock      the built-in demo provider, for trying the UI without any AI
 *   null      no assistant at all: a file manager with a browser
 *
 * The capability contract is MCP (see weave-mcp.cjs), which is why `external`
 * works for every vendor without per-vendor code.
 */

export type AssistantMode = 'embed' | 'external' | 'mock' | 'null'

export interface AssistantConfig {
  mode: AssistantMode
  /** URL shown in `embed` mode. */
  url: string
}

export interface ProviderDescriptor {
  id: AssistantMode
  label: string
  summary: string
  /** Whether this mode needs a URL. */
  needsUrl: boolean
  /** What the user has to do, shown in the panel. */
  hint: string
}

export const PROVIDERS: ProviderDescriptor[] = [
  {
    id: 'embed',
    label: '内嵌任意 AI 界面',
    summary: '把任何提供 Web 界面的助手嵌进面板：填它的地址即可。',
    needsUrl: true,
    hint: '填入助手的 Web 地址。若它支持 MCP，再按「外部」页的配置把 Weave 接给它。',
  },
  {
    id: 'external',
    label: '外部客户端（MCP）',
    summary: '不内嵌。用你自己的 AI 客户端通过 MCP 驱动 Weave。',
    needsUrl: false,
    hint: '把你客户端的 MCP 配置指向 weave-mcp.cjs，Weave 会在这里显示它正在做什么。',
  },
  {
    id: 'mock',
    label: '内置演示',
    summary: '不接任何 AI，用模拟数据展示面板形态。',
    needsUrl: false,
    hint: '演示模式：工具卡片与产物都是模拟的，不会真正执行。',
  },
  {
    id: 'null',
    label: '不启用助手',
    summary: '纯文件管理器 + 浏览器。',
    needsUrl: false,
    hint: '助手面板已关闭。随时可以在这里改回来。',
  },
]

export function providerFor(mode: AssistantMode): ProviderDescriptor {
  return PROVIDERS.find((p) => p.id === mode) ?? PROVIDERS[2]
}

export const DEFAULT_ASSISTANT: AssistantConfig = { mode: 'mock', url: '' }

/** Validate a configured URL; empty means "not configured yet". */
export function isValidAssistantUrl(url: string): boolean {
  const text = (url ?? '').trim()
  if (!text) return false
  try {
    const parsed = new URL(text)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * The MCP snippet to paste into any client.
 *
 * Deliberately generic: it is the same JSON for every vendor, which is what
 * "not bound to DSH" means in practice.
 */
export interface McpSnippetOptions {
  /** 可执行文件；默认 'node'。打包版会传 Weave.exe（配 ELECTRON_RUN_AS_NODE）。 */
  command?: string
  env?: Record<string, string>
}

/**
 * 生成 MCP 客户端要粘的配置。
 *
 * 默认写 'node' 是错的默认值：很多 Windows 机器 PATH 里没有 node，粘过去会报
 * "找不到命令"，而用户看不到原因。调用方应传 Weave 自己的可执行文件 +
 * ELECTRON_RUN_AS_NODE，那样零前置条件。
 */
export function mcpConfigSnippet(scriptPath: string, options: McpSnippetOptions = {}): string {
  const command = options.command ?? 'node'
  const server: Record<string, unknown> = { command, args: [scriptPath] }
  if (options.env && Object.keys(options.env).length > 0) server.env = options.env
  return JSON.stringify({ mcpServers: { weave: server } }, null, 2)
}
