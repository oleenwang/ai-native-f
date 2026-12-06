import { useEffect, useMemo, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { GROUPS, groupSpec, type PermissionGroup } from '../core/permissions'
import { describeGrant } from '../core/grants'
import { SHORTCUTS, findConflicts } from '../core/shortcuts'
import { isElectron } from '../core/fs-bridge'
import { mcpConfigSnippet, providerFor } from '../core/assistant-providers'
import SlotHost from './SlotHost'
import { currentFolder, type WeaveSlotProps } from '../core/slot-providers'

/**
 * Settings.
 *
 * One place for the things a user can change about the app itself: appearance,
 * which permission groups the assistant may use, the keyboard map (generated
 * from the same table the app binds), and the domain policy the browser obeys.
 *
 * Everything here is read from the live source of truth rather than a copy, so
 * the panel cannot drift from behaviour.
 */
export default function SettingsDialog() {
  const state = useStoreSnapshot()
  const [tab, setTab] = useState<'ai' | 'appearance' | 'permissions' | 'shortcuts' | 'network' | 'about'>('ai')

  if (!state.settingsOpen) return null

  // Slot sections are hosted at the end of the page body, so a contribution is
  // appended to whichever tab is open. The open tab travels as a controlled
  // prop, which is how a contribution declares the one page it belongs to.
  const slotProps: WeaveSlotProps = {
    folder: currentFolder(state.panes, state.activePaneId),
    tab,
  }

  return (
    <div className="dialog" role="dialog" aria-modal="true" aria-label="设置" onClick={() => store.setSettingsOpen(false)}>
      <div className="dialog__panel settings" onClick={(e) => e.stopPropagation()}>
        <header className="dialog__head">
          <span>设置</span>
          <button className="iconbtn" aria-label="关闭设置" onClick={() => store.setSettingsOpen(false)}>
            ✕
          </button>
        </header>

        <nav className="settings__tabs" role="tablist">
          {(
            [
              ['ai', 'AI 助手'],
              ['appearance', '外观'],
              ['permissions', '权限'],
              ['shortcuts', '快捷键'],
              ['network', '网络'],
              ['about', '关于'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              className={`settings__tab${tab === key ? ' settings__tab--active' : ''}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="settings__body">
          {tab === 'ai' && <AiTab />}
          {tab === 'appearance' && <AppearanceTab />}
          {tab === 'permissions' && <PermissionsTab />}
          {tab === 'shortcuts' && <ShortcutsTab />}
          {tab === 'network' && <NetworkTab />}
          {tab === 'about' && <AboutTab />}
          {/* Contributions end every page; each one picks its own page from `tab`. */}
          <SlotHost name="settings.sections" slotProps={slotProps} />
        </div>
      </div>
    </div>
  )
}

function AppearanceTab() {
  const state = useStoreSnapshot()
  return (
    <>
      <div className="settings__row">
        <div>
          <div className="settings__label">主题</div>
          <div className="settings__hint">深色更适合长时间浏览与采集。</div>
        </div>
        <div className="settings__choices">
          {(['dark', 'light'] as const).map((theme) => (
            <button
              key={theme}
              className={`iconbtn${state.theme === theme ? ' iconbtn--accent' : ''}`}
              onClick={() => store.setTheme(theme)}
            >
              {theme === 'dark' ? '深色' : '浅色'}
            </button>
          ))}
        </div>
      </div>

      <div className="settings__row">
        <div>
          <div className="settings__label">助手面板停靠</div>
          <div className="settings__hint">底部适合宽内容，左右适合窄屏。</div>
        </div>
        <div className="settings__choices">
          {(['bottom', 'left', 'right'] as const).map((dock) => (
            <button
              key={dock}
              className={`iconbtn${state.assistantDock === dock ? ' iconbtn--accent' : ''}`}
              onClick={() => store.setAssistantDock(dock)}
            >
              {dock === 'bottom' ? '底部' : dock === 'left' ? '左侧' : '右侧'}
            </button>
          ))}
        </div>
      </div>
    </>
  )
}

function PermissionsTab() {
  const state = useStoreSnapshot()

  return (
    <>
      <div className="settings__hint" style={{ marginBottom: 8 }}>
        这些开关决定助手与 AI 客户端能做什么。关闭的组每次都要人工确认；锁定的组连确认都不给。
      </div>
      {GROUPS.map((group) => (
        <label key={group.id} className="settings__row settings__row--toggle">
          <div>
            <div className="settings__label">
              {group.label}
              {group.locked && <span className="settings__badge">锁定</span>}
            </div>
            <div className="settings__hint">{group.description}</div>
          </div>
          <input
            type="checkbox"
            aria-label={group.label}
            disabled={group.locked}
            checked={group.locked ? false : Boolean(state.permissions[group.id as PermissionGroup])}
            onChange={(e) => store.setPermission(group.id as PermissionGroup, e.target.checked)}
          />
        </label>
      ))}

      {/*
        授权列表。有了它，上面那些开关就不用为了"让 AI 干活"而全部打开 ——
        用户可以只给某个文件夹、某个分组、一段时间，然后随时撤销。
      */}
      <div className="settings__sectionhead">
        <span className="settings__label">临时授权</span>
        <span className="settings__hint">
          {state.grants.length > 0
            ? `${state.grants.length} 条生效中`
            : '还没有。确认卡上选「这个文件夹 · 30 分钟」就会在这里出现一条。'}
        </span>
      </div>
      {state.grants.length === 0 && (
        <div className="settings__hint" style={{ marginBottom: 8 }}>
          没有授权时，AI 每做一个需要确认的动作都会弹卡。给一次范围授权后，
          它在那个范围内就能连续干活 —— 不用逐个文件点同意。
        </div>
      )}
      {state.grants.map((grant) => (
        <div key={grant.id} className="settings__grant">
          <div style={{ minWidth: 0 }}>
            <div className="settings__label">
              {groupSpec(grant.group).label}
              <span className="settings__badge" style={{ marginLeft: 6 }}>
                {grant.scope === 'global' ? '全局' : '目录'}
              </span>
            </div>
            <div className="settings__hint" style={{ wordBreak: 'break-all' }}>
              {grant.folder ?? '任何位置'} · {describeGrant(grant)}
            </div>
          </div>
          <button className="iconbtn" onClick={() => store.revokeGrant(grant.id)}>
            撤销
          </button>
        </div>
      ))}
      {state.grants.length > 0 && (
        <div className="settings__choices" style={{ marginTop: 8 }}>
          <button className="iconbtn" onClick={() => store.clearGrants()}>
            全部撤销
          </button>
        </div>
      )}
    </>
  )
}

function ShortcutsTab() {
  const conflicts = useMemo(() => findConflicts(), [])
  const state = useStoreSnapshot()

  return (
    <>
      {conflicts.length > 0 ? (
        <div className="settings__warn" role="alert">
          发现 {conflicts.length} 处快捷键冲突：
          {conflicts.map((c) => ` ${c.combo} → ${c.ids.join(' / ')}`).join('；')}
        </div>
      ) : (
        <div className="settings__ok">快捷键无冲突（共 {SHORTCUTS.length} 条）。</div>
      )}

      <table className="settings__table">
        <thead>
          <tr>
            <th>按键</th>
            <th>动作</th>
          </tr>
        </thead>
        <tbody>
          {SHORTCUTS.map((binding) => (
            <tr key={`${binding.combo}-${binding.id}`}>
              <td>
                <kbd>{binding.combo}</kbd>
              </td>
              <td>{binding.label}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="settings__hint" style={{ marginTop: 8 }}>
        这张表就是应用实际绑定的那张表，不是手写文档。当前主题：{state.theme === 'dark' ? '深色' : '浅色'}。
      </div>
    </>
  )
}

function NetworkTab() {
  const [policy, setPolicy] = useState<{ allow: string[]; deny: string[]; limit: { max: number; windowMs: number } } | null>(null)
  const [denyText, setDenyText] = useState('')
  const [status, setStatus] = useState('')

  useEffect(() => {
    if (!isElectron()) return
    void window.weave?.policy?.get?.().then((value) => {
      setPolicy(value)
      setDenyText((value?.deny ?? []).join('\n'))
    })
  }, [])

  if (!isElectron()) {
    return <div className="settings__hint">浏览器原型里没有域名策略。</div>
  }

  const save = async () => {
    const deny = denyText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const next = await window.weave?.policy?.set?.({ deny })
    setPolicy(next)
    setStatus('已保存')
    window.setTimeout(() => setStatus(''), 1500)
  }

  return (
    <>
      <div className="settings__row">
        <div>
          <div className="settings__label">速率限制</div>
          <div className="settings__hint">
            {policy ? `每 ${Math.round(policy.limit.windowMs / 1000)} 秒最多 ${policy.limit.max} 次` : '读取中…'}
          </div>
        </div>
      </div>

      <div className="settings__label" style={{ marginTop: 10 }}>
        拒绝列表（每行一个域名）
      </div>
      <div className="settings__hint">本地回环地址永远放行，避免挡住自己的测试页面。</div>
      <textarea
        className="settings__textarea"
        aria-label="拒绝列表"
        rows={6}
        value={denyText}
        onChange={(e) => setDenyText(e.target.value)}
        placeholder="ads.example.com"
      />
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 }}>
        <button className="iconbtn iconbtn--accent" onClick={() => void save()}>
          保存
        </button>
        {status && <span className="settings__ok">{status}</span>}
      </div>
    </>
  )
}

/**
 * About: version and update check.
 *
 * The build is portable, so there is nothing to install automatically — the
 * check only reports and offers a download link. Saying that plainly beats a
 * button that pretends to self-update and then does nothing.
 */
function AboutTab() {
  const [version, setVersion] = useState('')
  const [state, setState] = useState<'idle' | 'checking' | 'done' | 'error'>('idle')
  const [result, setResult] = useState<{
    ok: boolean
    current: string
    latest: string | null
    hasUpdate: boolean
    name?: string | null
    notes?: string | null
    downloadUrl?: string | null
    error?: string
  } | null>(null)

  useEffect(() => {
    if (!isElectron()) return
    void window.weave?.appInfo?.version?.().then((value) => setVersion(value ?? ''))
  }, [])

  const check = async () => {
    setState('checking')
    setResult(null)
    try {
      const value = await window.weave?.appInfo?.checkUpdate?.()
      if (!value) {
        setState('error')
        return
      }
      setResult(value)
      setState(value.ok ? 'done' : 'error')
    } catch {
      setState('error')
    }
  }

  if (!isElectron()) {
    return <div className="settings__hint">浏览器原型里没有更新检查。</div>
  }

  return (
    <>
      <div className="settings__row">
        <div>
          <div className="settings__label">当前版本</div>
          <div className="settings__hint">便携版，不含安装器与自动安装。</div>
        </div>
        <div className="settings__choices">
          <span className="detailbar__val">{version || '读取中…'}</span>
        </div>
      </div>

      <div className="settings__row">
        <div>
          <div className="settings__label">检查更新</div>
          <div className="settings__hint">
            通过 GitHub Releases 检查。有新版本时给出下载链接，需要你手动替换文件夹。
          </div>
        </div>
        <div className="settings__choices">
          <button
            className="iconbtn iconbtn--accent"
            disabled={state === 'checking'}
            onClick={() => void check()}
          >
            {state === 'checking' ? '检查中…' : '检查更新'}
          </button>
        </div>
      </div>

      {state === 'done' && result && (
        <div className="settings__row">
          <div>
            <div className="settings__label">
              {result.hasUpdate ? `有新版本 ${result.latest}` : '已是最新版本'}
            </div>
            {result.hasUpdate && result.notes && (
              <div
                className="settings__hint"
                style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}
              >
                {result.notes.slice(0, 600)}
              </div>
            )}
            {result.hasUpdate && !result.downloadUrl && (
              <div className="settings__hint">该版本还没有上传下载文件。</div>
            )}
          </div>
          <div className="settings__choices">
            {result.hasUpdate && result.downloadUrl && (
              <button
                className="iconbtn iconbtn--accent"
                onClick={() => void window.weave?.appInfo?.openExternal?.(result.downloadUrl!)}
              >
                下载
              </button>
            )}
          </div>
        </div>
      )}

      {state === 'error' && (
        <div className="settings__warn" role="alert">
          {result?.error ?? '检查失败：网络不可用或没有配置访问令牌。'}
        </div>
      )}
    </>
  )
}

/**
 * AI 助手设置。
 *
 * 这个页签是补上的：provider 选择器原本只存在于助手面板内部的「设置」标签里，
 * 而面板文案写的是"到「设置」里换"，用户按字面去找应用设置（齿轮）会扑空 ——
 * 那里当时没有任何 AI 项。现在按"你想怎么用 AI"来问，而不是按实现术语。
 */
function AiTab() {
  const state = useStoreSnapshot()
  const [mcp, setMcp] = useState<{ scriptPath: string; enabled: boolean; port: number | null; runner?: { command: string; env: Record<string, string> } } | null>(null)
  const [url, setUrl] = useState(state.assistantUrl ?? '')
  const [copied, setCopied] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!isElectron()) return
    void window.weave?.mcp?.config?.().then((value) => setMcp(value ?? null))
  }, [])

  const snippet = useMemo(
    () =>
      mcp
        ? mcpConfigSnippet(mcp.scriptPath, {
            command: mcp.runner?.command,
            env: mcp.runner?.env,
          })
        : '',
    [mcp],
  )

  const copySnippet = async () => {
    try {
      await navigator.clipboard.writeText(snippet)
      setCopied(true)
      setNotice('已复制，粘到客户端的 MCP 配置里，然后重启那个客户端。')
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setNotice('复制失败，请手动选中下面这段。')
    }
  }

  const choose = (mode: 'embed' | 'external' | 'mock' | 'null') => {
    if (mode === 'embed') {
      store.setAssistantProvider('embed', url || state.assistantUrl)
      return
    }
    store.setAssistantProvider(mode)
    setNotice(null)
  }

  return (
    <>
      <div className="settings__row">
        <div>
          <div className="settings__label">现在用的是</div>
          <div className="settings__hint">在下面选一个。选错随时可以改回来，不会丢东西。</div>
        </div>
        <div className="settings__choices">
          <span className="settings__badge">{providerFor(state.assistantMode).label}</span>
        </div>
      </div>

      {/* ---- 推荐：外部客户端 ---- */}
      <div className={`settings__card${state.assistantMode === 'external' ? ' settings__card--on' : ''}`}>
        <div className="settings__cardhead">
          <span className="settings__cardtitle">用你自己的 AI（推荐）</span>
          <span className="settings__tag">MCP</span>
        </div>
        <p className="settings__cardbody">
          你已经在用的 AI 客户端 —— DSH、Claude Desktop、Cursor、Cline 等等 —— 都能直接操作 Weave
          里你正在看的文件和网页。Weave 自带一个 MCP 服务，配置一次就行，不用改任何代码。
        </p>
        <ol className="settings__steps">
          <li>复制下面这段配置。</li>
          <li>粘到你那个 AI 客户端的 MCP 配置里（一个 JSON 文件）。</li>
          <li>重启那个客户端。之后它就能调用 <code>weave_*</code> 开头的工具。</li>
        </ol>
        <pre className="settings__code">{snippet || '（读取 Weave 的 MCP 配置…）'}</pre>
        <div className="settings__cardactions">
          <button className="iconbtn iconbtn--accent" onClick={() => void copySnippet()} disabled={!snippet}>
            {copied ? '已复制' : '复制配置'}
          </button>
          <button
            className={`iconbtn${state.assistantMode === 'external' ? '' : ' iconbtn--accent'}`}
            onClick={() => choose('external')}
          >
            {state.assistantMode === 'external' ? '当前就是这个' : '用这个'}
          </button>
        </div>
        <div className="settings__hint">
          {mcp?.runner?.command
            ? '配置里用的是 Weave 自己的可执行文件（以 Node 模式运行），所以不需要另外安装 Node.js。'
            : '配置里默认写 node，需要机器上装过 Node.js 并在 PATH 里。'}
        </div>
      </div>

      {/* ---- 内嵌 ---- */}
      <div className={`settings__card${state.assistantMode === 'embed' ? ' settings__card--on' : ''}`}>
        <div className="settings__cardhead">
          <span className="settings__cardtitle">把 AI 网页嵌进右侧面板</span>
        </div>
        <p className="settings__cardbody">
          如果那个助手有网页版，可以直接嵌进来，不用切窗口。填它的地址。
        </p>
        <div className="settings__inline">
          <input
            className="settings__input"
            value={url}
            placeholder="https://…（助手网页地址）"
            onChange={(event) => setUrl(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') choose('embed')
            }}
          />
          <button className="iconbtn iconbtn--accent" onClick={() => choose('embed')}>
            {state.assistantMode === 'embed' ? '更新地址' : '用这个'}
          </button>
        </div>
        <div className="settings__hint">
          嵌进来的网页默认拿不到 Weave 的能力（跨域限制）。要让它操作文件，还是走上面的 MCP。
        </div>
      </div>

      {/* ---- 演示 / 关闭 ---- */}
      <div className="settings__row">
        <div>
          <div className="settings__label">先看看长什么样 / 不要助手</div>
          <div className="settings__hint">
            演示模式用假数据展示面板形态，不接任何 AI、不执行任何操作。
          </div>
        </div>
        <div className="settings__choices">
          <button
            className={`iconbtn${state.assistantMode === 'mock' ? '' : ' iconbtn--accent'}`}
            onClick={() => choose('mock')}
          >
            {state.assistantMode === 'mock' ? '当前是演示' : '演示模式'}
          </button>
          <button className="iconbtn" onClick={() => choose('null')}>
            {state.assistantMode === 'null' ? '当前已关闭' : '关掉助手'}
          </button>
        </div>
      </div>

      {notice && (
        <div className="settings__hint" role="status">
          {notice}
        </div>
      )}
    </>
  )
}