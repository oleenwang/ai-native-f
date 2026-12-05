import { useEffect, useRef, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import type { ToolCall } from '../core/types'

/**
 * The DSH assistant panel.
 *
 * The provider is pluggable; the prototype uses a mock that streams text,
 * tool cards and artifacts. The real provider talks to DSH over MCP.
 */
export default function AssistantPanel({
  onOpenArtifact,
}: {
  onOpenArtifact: (path: string) => void
}) {
  const state = useStoreSnapshot()
  const [draft, setDraft] = useState('')
  const [tab, setTab] = useState<'session' | 'artifacts' | 'log' | 'settings'>('session')
  const logRef = useRef<HTMLDivElement>(null)

  const allArtifacts = state.messages.flatMap((m) => m.artifacts)

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [state.messages])

  // Drag the top edge to resize the docked panel.
  const startResize = (event: React.PointerEvent) => {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = state.assistantHeight

    const onMove = (moveEvent: PointerEvent) => {
      store.setAssistantHeight(startHeight - (moveEvent.clientY - startY))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const send = () => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    const messageId = `m${Date.now()}`
    store.pushMessage({ id: messageId, role: 'user', text, tools: [], artifacts: [] })
    const replyId = `${messageId}-r`
    store.pushMessage({ id: replyId, role: 'assistant', text: '', tools: [], artifacts: [] })
    // The prototype dispatches through the action table, exactly as the real
    // assistant would.
    void (async () => {
      const { assistantBridge } = await import('./assistantBridge')
      await assistantBridge.send(text, replyId)
    })()
  }

  return (
    <section
      className={`assistant${
        state.assistantDock === 'left' ? ' assistant--left' : state.assistantDock === 'right' ? ' assistant--right' : ''
      }`}
      style={state.assistantDock === 'bottom' ? { height: state.assistantHeight } : undefined}
    >
      {state.assistantDock === 'bottom' && (
        <div className="assistant__resize" onPointerDown={startResize} title="拖动调整高度" />
      )}
      <header className="assistant__header">
        <button className="iconbtn" title="折叠/展开" onClick={() => store.toggleAssistant()}>
          ▾
        </button>
        <span className="assistant__title">DSH 助手</span>

        <div className="assistant__tabs">
          {(['session', 'artifacts', 'log', 'settings'] as const).map((key) => (
            <button
              key={key}
              className={`assistant__tab${tab === key ? ' assistant__tab--active' : ''}`}
              onClick={() => setTab(key)}
            >
              {key === 'session' ? '会话' : key === 'artifacts' ? '产物' : key === 'log' ? '日志' : '设置'}
            </button>
          ))}
        </div>

        <div style={{ flex: 1 }} />

        <div className="assistant__status">
          <span className="assistant__dot" />
          {state.assistantConnected ? '已连接' : '未连接'}
        </div>
        <button
          className="iconbtn"
          title="停靠位置"
          onClick={() => {
            const order = ['bottom', 'left', 'right'] as const
            const index = order.indexOf(state.assistantDock === 'float' ? 'bottom' : state.assistantDock)
            store.setAssistantDock(order[(index + 1) % order.length])
          }}
        >
          ⇱
        </button>
      </header>

      {tab === 'session' && (
        <>
          <div className="assistant__log" ref={logRef}>
            {state.messages.length === 0 && (
              <div className="hint">
                试试：<b>抓取 example.com 的套餐列表，存成 csv</b>
                <br />
                助手会调用浏览器工具，把结果落盘成文件，并在这里给出产物卡片。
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
              placeholder="给 DSH 发消息…"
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
      )}

      {tab === 'artifacts' && (
        <div className="assistant__log">
          {allArtifacts.length === 0 && <div className="hint">还没有产物。</div>}
          {allArtifacts.map((artifact) => (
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
      )}

      {tab === 'log' && (
        <div className="assistant__log">
          <div className="hint">
            活动记录：每次工具调用都会写进本机日志，不记录文件内容。
            <br />
            原型阶段未实现。
          </div>
        </div>
      )}

      {tab === 'settings' && (
        <div className="assistant__log">
          <div className="hint">
            助手引擎可替换：DSH（MCP）、任意 MCP 客户端、或未配置。
            <br />
            权限分组沿用统一动作表的风险分级。
          </div>
          <div className="detailbar__row" style={{ padding: '6px 0' }}>
            <span className="detailbar__key">当前引擎</span>
            <span className="detailbar__val">DSH（原型为 mock provider）</span>
          </div>
          <div className="detailbar__row" style={{ padding: '6px 0' }}>
            <span className="detailbar__key">停靠位置</span>
            <span className="detailbar__val">{state.assistantDock}</span>
          </div>
        </div>
      )}
    </section>
  )
}

function ToolCallCard({ tool }: { tool: ToolCall }) {
  const [open, setOpen] = useState(false)
  const statusLabel =
    tool.status === 'ok' ? '✓' : tool.status === 'error' ? '✕' : '⋯'

  return (
    <div className="toolcard">
      <button className="toolcard__head" onClick={() => setOpen((v) => !v)}>
        <span className={`toolcard__status toolcard__status--${tool.status}`}>{statusLabel}</span>
        <span className="toolcard__name">{tool.name}</span>
        <span className="toolcard__summary">{tool.summary ?? tool.error ?? ''}</span>
      </button>
      {open && (
        <div className="toolcard__body">
          {tool.args ? JSON.stringify(tool.args, null, 2) : '（无参数）'}
        </div>
      )}
    </div>
  )
}
