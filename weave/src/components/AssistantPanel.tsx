import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import type { ToolCall } from '../core/types'
import { PROVIDERS, isValidAssistantUrl, mcpConfigSnippet, providerFor } from '../core/assistant-providers'
import { isElectron } from '../core/fs-bridge'
import { getSlotSnapshot, listSlotContributions, subscribeSlots, type SlotContribution } from '../core/slots'
import SlotHost from './SlotHost'
import { currentFolder, type WeaveSlotProps } from '../core/slot-providers'
import { ChevronDownIcon, PanelIcon } from './icons'

/**
 * The tab a slot contribution adds to the assistant.
 *
 * The registry contract is `name + id + component`, with no label field, and
 * `slots.ts` is the frozen seam here. So a contribution that wants a tab carries
 * its label as a static on the component, and the host reads it defensively —
 * an unnamed contribution still gets a tab, labelled by its id.
 */
function slotTabLabel(contribution: SlotContribution): string {
  const label = (contribution.component as { tabLabel?: unknown }).tabLabel
  return typeof label === 'string' && label.trim() ? label.trim() : contribution.id
}

/** Tab id used for a slot-contributed tab, namespaced so it cannot collide. */
const SLOT_TAB_PREFIX = 'slot:'

/**
 * The assistant panel: a host, not a product.
 *
 * The panel renders whatever the user configured (see assistant-providers.ts).
 * `embed` shows any assistant's own web UI; `external` shows the MCP snippet and
 * live activity from whatever client the user runs. Nothing here names a vendor.
 */
export default function AssistantPanel({
  onOpenArtifact,
}: {
  onOpenArtifact: (path: string) => void
}) {
  const state = useStoreSnapshot()
  const mode = state.assistantMode
  // A slot tab is namespaced, so `string` rather than a closed union: the tab bar
  // grows with whatever the registry contributes.
  const [tab, setTab] = useState<string>('panel')

  // The registry is the source of truth for contributed tabs, and it notifies on
  // every install/dispose, so a plugin appearing adds its tab without a reload.
  const slotTabs = useSyncExternalStore(
    subscribeSlots,
    () => getSlotSnapshot('assistant.tabs'),
    () => getSlotSnapshot('assistant.tabs'),
  )
  const slotActive = tab.startsWith(SLOT_TAB_PREFIX)
  const slotProps: WeaveSlotProps = {
    folder: currentFolder(state.panes, state.activePaneId),
    compact: state.assistantDock === 'float',
  }

  const dockClass =
    state.assistantDock === 'left'
      ? ' assistant--left'
      : state.assistantDock === 'right'
        ? ' assistant--right'
        : state.assistantDock === 'float'
          ? ' assistant--float'
          : ''

  const startResize = (event: React.PointerEvent) => {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = state.assistantHeight
    const onMove = (moveEvent: PointerEvent) => store.setAssistantHeight(startHeight - (moveEvent.clientY - startY))
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  return (
    <section
      className={`assistant${dockClass}`}
      style={state.assistantDock === 'bottom' ? { height: state.assistantHeight } : undefined}
    >
      {state.assistantDock === 'bottom' && (
        <div className="assistant__resize" onPointerDown={startResize} title="拖动调整高度" />
      )}

      <header className="assistant__header">
        <button className="iconbtn" title="折叠/展开" aria-label="折叠或展开助手" onClick={() => store.toggleAssistant()}>
          <ChevronDownIcon />
        </button>
        <span className="assistant__title">{providerFor(mode).label}</span>

        <div className="assistant__tabs">
          {(['panel', 'artifacts', 'activity', 'plugins', 'settings'] as const).map((key) => (
            <button
              key={key}
              className={`assistant__tab${tab === key ? ' assistant__tab--active' : ''}`}
              onClick={() => setTab(key)}
            >
              {key === 'panel'
                ? '助手'
                : key === 'artifacts'
                  ? '产物'
                  : key === 'activity'
                    ? '活动'
                    : key === 'plugins'
                      ? '插件'
                      : '设置'}
            </button>
          ))}
          {/* Slot-contributed tabs come after the built-in ones. */}
          {slotTabs.map((contribution) => {
            const key = `${SLOT_TAB_PREFIX}${contribution.id}`
            return (
              <button
                key={key}
                data-slot-tab={contribution.id}
                className={`assistant__tab${tab === key ? ' assistant__tab--active' : ''}`}
                onClick={() => setTab(key)}
              >
                {slotTabLabel(contribution)}
              </button>
            )
          })}
        </div>

        <div style={{ flex: 1 }} />

        <div className="assistant__status">
          <span className="assistant__dot" />
          {mode === 'external' ? 'MCP' : mode === 'embed' ? '内嵌' : mode === 'mock' ? '演示' : '关闭'}
        </div>
        <button
          className="iconbtn"
          title="停靠位置"
          onClick={() => {
            const order = ['float', 'bottom', 'left', 'right'] as const
            const index = order.indexOf(state.assistantDock as (typeof order)[number])
            store.setAssistantDock(order[(index + 1) % order.length])
          }}
        >
          <PanelIcon />
        </button>
      </header>

      {tab === 'panel' && (
        <>
          {mode === 'embed' && <EmbeddedAssistant url={state.assistantUrl} />}
          {mode === 'external' && <ExternalAssistant />}
          {mode === 'null' && (
            <div className="assistant__log">
              <div className="hint">
                助手已关闭。这是一个纯文件管理器 + 浏览器。
                <br />
                需要时到「设置 → AI 助手」换回其他模式。
              </div>
            </div>
          )}
          {mode === 'mock' && <MockAssistant onOpenArtifact={onOpenArtifact} />}
        </>
      )}

      {tab === 'artifacts' && <ArtifactsTab onOpenArtifact={onOpenArtifact} />}
      {tab === 'activity' && <ActivityTab />}
      {tab === 'plugins' && <PluginsTab />}
      {tab === 'settings' && <SettingsTab />}

      {/* The slot area stays mounted while another tab is open: the host's
          effect is what installs the built-in contributions, and the tab bar is
          built from that same registry. Hiding it keeps the install alive. */}
      <div
        data-testid="assistant-slot-area"
        style={{
          display: slotActive ? 'flex' : 'none',
          flex: slotActive ? 1 : undefined,
          minHeight: 0,
          flexDirection: 'column',
          overflow: 'auto',
        }}
      >
        <SlotHost name="assistant.tabs" slotProps={slotProps} />
      </div>
    </section>
  )
}

/* --------------------------------------------------------------------------
 * embed: any assistant that ships a web UI
 * ------------------------------------------------------------------------ */

function EmbeddedAssistant({ url }: { url: string }) {
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host || !isValidAssistantUrl(url) || !isElectron()) return

    // Same reasoning as the website pane: a webview is a separate document with
    // its own session, and JSX cannot render the tag in this setup.
    const element = document.createElement('webview') as HTMLElement
    element.setAttribute('src', url.trim())
    element.setAttribute('partition', 'persist:weave-assistant')
    element.className = 'assistant__embed'
    host.replaceChildren(element)

    return () => host.replaceChildren()
  }, [url])

  if (!isValidAssistantUrl(url)) {
    return (
      <div className="assistant__log">
        <div className="hint">
          还没有填写助手地址。
          <br />
          到「设置 → AI 助手」，点一下就能把你正在用的 AI 接上。
        </div>
      </div>
    )
  }

  if (!isElectron()) {
    return (
      <div className="assistant__log">
        <div className="hint">
          浏览器原型里不内嵌外部助手。
          <br />
          地址：{url}
        </div>
      </div>
    )
  }

  return <div className="assistant__embedhost" ref={hostRef} />
}

/* --------------------------------------------------------------------------
 * external: the user runs their own MCP client
 * ------------------------------------------------------------------------ */

interface McpConfig {
  scriptPath: string
  enabled: boolean
  port: number | null
}

interface ActivityRecord {
  tool: string
  args: string
  ok: boolean
  at: number
  durationMs: number
  preview: string
}

function ExternalAssistant() {
  const [config, setConfig] = useState<McpConfig | null>(null)

  useEffect(() => {
    void window.weave?.mcp?.config?.().then(setConfig)
  }, [])

  const snippet = useMemo(
    () => (config ? mcpConfigSnippet(config.scriptPath) : ''),
    [config],
  )

  return (
    <div className="assistant__log">
      <div className="hint">
        外部客户端模式：Weave 不内嵌任何 AI 界面。用你自己的客户端（Claude Desktop、Qoder、
        WorkBuddy、Cursor 或自建 agent）通过 MCP 驱动 Weave。
      </div>

      <div className="detailbar__row">
        <span className="detailbar__key">桥接状态</span>
        <span className="detailbar__val">
          {config ? (config.enabled ? `已启用 · 端口 ${config.port}` : '未启用') : '读取中…'}
        </span>
      </div>

      {snippet && (
        <>
          <div className="detailbar__key" style={{ marginTop: 6 }}>
            把这段配置贴进你的客户端
          </div>
          <pre className="preview__code" style={{ maxHeight: 140, overflow: 'auto' }}>
            {snippet}
          </pre>
          <div className="hint">所有客户端用的是同一段配置 —— 这是「不绑定某个产品」的意思。</div>
        </>
      )}

      <div className="detailbar__key" style={{ marginTop: 6 }}>
        最近调用
      </div>
      <ActivityList />
    </div>
  )
}

function ActivityList() {
  const [items, setItems] = useState<ActivityRecord[]>([])

  useEffect(() => {
    let cancelled = false
    const load = () => {
      void window.weave?.mcp?.activity?.().then((list) => {
        if (!cancelled) setItems(Array.isArray(list) ? list : [])
      })
    }
    load()
    const unsubscribe = window.weave?.mcp?.onActivity?.(() => load())
    const timer = window.setInterval(load, 3000)
    return () => {
      cancelled = true
      unsubscribe?.()
      window.clearInterval(timer)
    }
  }, [])

  if (!items.length) return <div className="hint">还没有外部调用。</div>

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {items.slice(0, 12).map((item, index) => (
        <div key={`${item.at}-${index}`} className="toolcard">
          <div className="toolcard__head" style={{ cursor: 'default' }}>
            <span className={`toolcard__status toolcard__status--${item.ok ? 'ok' : 'error'}`}>
              {item.ok ? '✓' : '✕'}
            </span>
            <span className="toolcard__name">{item.tool}</span>
            <span className="toolcard__summary">{item.preview}</span>
            <span className="detailbar__key">{item.durationMs}ms</span>
          </div>
        </div>
      ))}
    </div>
  )
}

function ActivityTab() {
  return (
    <div className="assistant__log">
      <div className="hint">外部客户端通过 MCP 调用 Weave 的记录。不依赖任何厂商的事件格式。</div>
      <ActivityList />
    </div>
  )
}

/* --------------------------------------------------------------------------
 * plugins: list, enable/disable, and render a panel plugin
 * ------------------------------------------------------------------------ */

interface PluginInfo {
  id: string
  name: string
  version: string | null
  description: string
  enabled: boolean
  valid: boolean
  errors: string[]
  hasMcp: boolean
  hasPanel: boolean
  panel: { title: string; url: string } | null
  tools: string[]
}

function PluginsTab() {
  const [plugins, setPlugins] = useState<PluginInfo[]>([])
  const [root, setRoot] = useState('')
  const [openPanel, setOpenPanel] = useState<PluginInfo | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = () => {
    void window.weave?.plugins?.list?.().then((list) => setPlugins(Array.isArray(list) ? list : []))
  }

  useEffect(() => {
    load()
    void window.weave?.plugins?.root?.().then((dir) => setRoot(dir ?? ''))
  }, [])

  const toggle = async (plugin: PluginInfo) => {
    setBusy(plugin.id)
    try {
      await window.weave?.plugins?.setEnabled?.(plugin.id, !plugin.enabled)
      load()
    } finally {
      setBusy(null)
    }
  }

  if (openPanel?.panel) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
        <div className="assistant__header" style={{ borderBottom: '1px solid var(--wg-border)' }}>
          <button className="iconbtn" onClick={() => setOpenPanel(null)}>
            ←
          </button>
          <span className="assistant__title">{openPanel.panel.title}</span>
        </div>
        <PluginPanelFrame url={openPanel.panel.url} />
      </div>
    )
  }

  return (
    <div className="assistant__log">
      <div className="hint">
        插件是带 <code>plugin.json</code> 的文件夹。能力插件通过 MCP 贡献工具，任何 AI 客户端都能调用；
        界面插件用 <code>ui.slots</code> 声明启用哪个内置 Slot 组件 —— 组件渲染在宿主自己的树里，继承主题变量，不是 iframe。
        插件跑在独立进程里，崩了不会拖垮 Weave。
      </div>
      {root && <div className="detailbar__row"><span className="detailbar__key">插件目录</span><span className="detailbar__val">{root}</span></div>}

      {plugins.length === 0 && <div className="hint">还没有安装插件。</div>}

      {plugins.map((plugin) => (
        <div key={plugin.id} className="toolcard" style={{ marginTop: 6 }}>
          <div className="toolcard__head" style={{ cursor: 'default' }}>
            <span className={`toolcard__status toolcard__status--${plugin.valid ? 'ok' : 'error'}`}>
              {plugin.valid ? '✓' : '✕'}
            </span>
            <span className="toolcard__name">{plugin.name}</span>
            <span className="toolcard__summary">
              {plugin.version ? `v${plugin.version}` : ''}
              {plugin.tools.length ? ` · ${plugin.tools.length} 个工具` : ''}
              {plugin.hasPanel ? ' · 面板' : ''}
            </span>
            <button className="iconbtn" disabled={busy === plugin.id} onClick={() => void toggle(plugin)}>
              {plugin.enabled ? '停用' : '启用'}
            </button>
            {plugin.hasPanel && plugin.panel && (
              <button className="iconbtn" onClick={() => setOpenPanel(plugin)}>
                打开
              </button>
            )}
          </div>
          {(plugin.description || plugin.errors.length > 0) && (
            <div className="toolcard__body">
              {plugin.description}
              {plugin.errors.length > 0 && `\n错误：${plugin.errors.join('；')}`}
            </div>
          )}
        </div>
      ))}

      <SlotContributionList />
    </div>
  )
}

/**
 * Live view of the slot registry.
 *
 * Slot contributions are the v2 plugin UI: a manifest declares an entry, the
 * host renders a component in its own tree (no iframe, so theme tokens apply).
 * The list is deliberately read-only — a plugin is enabled/disabled through its
 * manifest, not from here.
 */
function SlotContributionList() {
  const [rows, setRows] = useState(() => listSlotContributions())
  useEffect(() => subscribeSlots(() => setRows(listSlotContributions())), [])

  return (
    <div data-testid="plugin-slot-list" style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div className="detailbar__key">Slot UI 贡献</div>
      {rows.length === 0 && <div className="hint">还没有 Slot 贡献。插件在 manifest 的 ui.slots 里声明启用哪个内置组件。</div>}
      {rows.map((row) => (
        <div key={`${row.name}:${row.id}`} className="detailbar__row">
          <span className="detailbar__key">{row.name}</span>
          <span className="detailbar__val">{row.id}</span>
        </div>
      ))}
    </div>
  )
}

function PluginPanelFrame({ url }: { url: string }) {
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host || !isElectron()) return
    const element = document.createElement('webview') as HTMLElement
    element.setAttribute('src', url)
    // A panel gets its own partition: it must not share cookies with browsing.
    element.setAttribute('partition', 'persist:weave-plugin-panel')
    element.className = 'assistant__embed'
    host.replaceChildren(element)
    return () => host.replaceChildren()
  }, [url])

  if (!isElectron()) {
    return <div className="assistant__log"><div className="hint">浏览器原型里不加载面板插件。</div></div>
  }
  return <div className="assistant__embedhost" ref={hostRef} />
}

/* --------------------------------------------------------------------------
 * mock: the built-in demo
 * ------------------------------------------------------------------------ */

function MockAssistant({ onOpenArtifact }: { onOpenArtifact: (path: string) => void }) {
  const state = useStoreSnapshot()
  const [draft, setDraft] = useState('')
  const logRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [state.messages])

  const send = () => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    const messageId = `m${Date.now()}`
    store.pushMessage({ id: messageId, role: 'user', text, tools: [], artifacts: [] })
    const replyId = `${messageId}-r`
    store.pushMessage({ id: replyId, role: 'assistant', text: '', tools: [], artifacts: [] })
    void (async () => {
      const { assistantBridge } = await import('./assistantBridge')
      await assistantBridge.send(text, replyId)
    })()
  }

  return (
    <>
      <div className="assistant__log" ref={logRef}>
        {state.messages.length === 0 && (
          <div className="hint">
            演示模式：工具卡片与产物都是模拟的。
            <br />
            要接真实 AI，打开「设置 → AI 助手」点一下「连接」，重启那个应用就行。
          </div>
        )}
        {state.messages.map((message) => (
          <div key={message.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {message.role === 'user' ? (
              <div className="msg msg--user">{message.text}</div>
            ) : (
              <>
                {message.text && <div className="msg msg--assistant">{message.text}</div>}
                {message.tools.map((tool) => (
                  <ToolCallCard key={tool.id} tool={tool} />
                ))}
                {message.artifacts.map((artifact) => (
                  <div key={artifact.id} className="artifact">
                    <span className="artifact__icon">📄</span>
                    <div className="artifact__body">
                      <div>{artifact.note ?? artifact.path.split(/[\\/]/).pop()}</div>
                      <div className="artifact__path">{artifact.path}</div>
                    </div>
                    <button className="iconbtn" onClick={() => onOpenArtifact(artifact.path)}>
                      打开
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
        ))}
      </div>

      <div className="assistant__composer">
        <textarea
          className="assistant__input"
          placeholder="演示模式：给模拟助手发消息…"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send()
            }
          }}
        />
        <button className="assistant__send" onClick={send} disabled={!draft.trim()}>
          发送
        </button>
      </div>
    </>
  )
}

function ToolCallCard({ tool }: { tool: ToolCall }) {
  const [open, setOpen] = useState(false)
  const statusLabel = tool.status === 'ok' ? '✓' : tool.status === 'error' ? '✕' : '⋯'

  return (
    <div className="toolcard">
      <button className="toolcard__head" onClick={() => setOpen((v) => !v)}>
        <span className={`toolcard__status toolcard__status--${tool.status}`}>{statusLabel}</span>
        <span className="toolcard__name">{tool.name}</span>
        <span className="toolcard__summary">{tool.summary ?? tool.error ?? ''}</span>
      </button>
      {open && <div className="toolcard__body">{tool.args ? JSON.stringify(tool.args, null, 2) : '（无参数）'}</div>}
    </div>
  )
}

/* --------------------------------------------------------------------------
 * artifacts + settings
 * ------------------------------------------------------------------------ */

function ArtifactsTab({ onOpenArtifact }: { onOpenArtifact: (path: string) => void }) {
  const state = useStoreSnapshot()
  const all = state.messages.flatMap((m) => m.artifacts)

  return (
    <div className="assistant__log">
      {all.length === 0 && <div className="hint">还没有产物。外部助手用 weave_browser_save 保存的文件会出现在这里。</div>}
      {all.map((artifact) => (
        <div key={artifact.id} className="artifact">
          <span className="artifact__icon">📄</span>
          <div className="artifact__body">
            <div>{artifact.note ?? artifact.path.split(/[\\/]/).pop()}</div>
            <div className="artifact__path">{artifact.path}</div>
          </div>
          <button className="iconbtn" onClick={() => onOpenArtifact(artifact.path)}>
            打开
          </button>
        </div>
      ))}
    </div>
  )
}

function SettingsTab() {
  const state = useStoreSnapshot()
  const [url, setUrl] = useState(state.assistantUrl)

  return (
    <div className="assistant__log">
      <div className="detailbar__key">选择助手来源</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
        {PROVIDERS.map((provider) => (
          <button
            key={provider.id}
            className={`palette__row${state.assistantMode === provider.id ? ' palette__row--active' : ''}`}
            style={{ borderRadius: 6, border: '1px solid var(--wg-border)' }}
            onClick={() => store.setAssistantProvider(provider.id)}
          >
            <span className="palette__title">{provider.label}</span>
            <span className="palette__group">{state.assistantMode === provider.id ? '当前' : '切换'}</span>
          </button>
        ))}
      </div>

      {providerFor(state.assistantMode).needsUrl && (
        <div style={{ marginTop: 10 }}>
          <div className="detailbar__key">助手 Web 地址</div>
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <input
              className="location__input"
              placeholder="http://127.0.0.1:56858/"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <button className="iconbtn iconbtn--accent" onClick={() => store.setAssistantProvider('embed', url)}>
              保存
            </button>
          </div>
          {url && !isValidAssistantUrl(url) && <div className="hint">只接受 http(s) 地址。</div>}
        </div>
      )}

      <div className="hint" style={{ marginTop: 10 }}>
        {providerFor(state.assistantMode).hint}
      </div>
    </div>
  )
}
