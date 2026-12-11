import { useEffect, useMemo, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { GROUPS, groupSpec, type PermissionGroup } from '../core/permissions'
import { describeGrant } from '../core/grants'
import { SHORTCUTS, findConflicts } from '../core/shortcuts'
import { isElectron } from '../core/fs-bridge'
import { mcpConfigSnippet, providerFor } from '../core/assistant-providers'
import SlotHost from './SlotHost'
import { SEPARATOR } from '../state/toolbar'
import { currentFolder, type WeaveSlotProps } from '../core/slot-providers'
import { XIcon } from './icons'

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
  const [tab, setTab] = useState<'ai' | 'appearance' | 'permissions' | 'shortcuts' | 'toolbar' | 'network' | 'about'>('ai')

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
            <XIcon size={13} />
          </button>
        </header>

        <nav className="settings__tabs" role="tablist">
          {(
            [
              ['ai', 'AI 助手'],
              ['appearance', '外观'],
              ['permissions', '权限'],
              ['shortcuts', '快捷键'],
              ['toolbar', '工具栏'],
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
          {tab === 'toolbar' && <ToolbarTab />}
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
              {/* locked 是**权限组 id**，不是 GroupSpec 上的字段。
                  之前写的是 group.locked（永远 undefined），于是「锁定」徽章
                  不显示、开关也不禁用 —— 用户能去开"只能本人完成"那组。 */}
              {group.id === 'locked' && <span className="settings__badge">锁定</span>}
            </div>
            <div className="settings__hint">{group.description}</div>
          </div>
          <input
            type="checkbox"
            aria-label={group.label}
            disabled={group.id === 'locked'}
            checked={group.id === 'locked' ? false : Boolean(state.permissions[group.id as PermissionGroup])}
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

/**
 * 工具栏自定义。
 *
 * Pulse 的"工具栏按习惯摆放：固定常用命令和程序，调整顺序、加入分隔线"。
 *
 * 用户固定的是**动作 id** —— 和菜单、右键、快捷键、AI 用的是同一张表，
 * 所以这里的按钮跑起来和它在本来的位置完全一致。
 */
function ToolbarTab() {
  const state = useStoreSnapshot()

  /* 不缓存 —— registry 在 App 挂载后才注册，缓存会拿到空列表。 */
  const allActions =
    (window as never as { __weaveRegistry?: { list: () => Array<{ id: string; title: string }> } }).__weaveRegistry?.list() ?? []

  const titles = new Map(allActions.map((def) => [def.id, def.title]))
  const items = state.toolbar.items
  const pinned = new Set(items.map((item) => item.id))
  const available = allActions.filter((def) => !pinned.has(def.id))

  return (
    <>
      <div className="settings__hint">
        把常用命令固定到顶栏。按钮执行的是同一个动作 —— 权限确认和撤销记录都照常生效。
      </div>

      <table className="settings__table">
        <thead>
          <tr>
            <th>顺序</th>
            <th>命令</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <tr key={`${item.id}-${index}`}>
              <td>{item.id === SEPARATOR ? '—' : index + 1}</td>
              <td>{item.id === SEPARATOR ? '（分隔线）' : (titles.get(item.id) ?? item.id)}</td>
              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                <button className="btn btn--small" disabled={index === 0} onClick={() => store.moveToolbarItem(index, index - 1)}>
                  上移
                </button>{' '}
                <button className="btn btn--small" disabled={index === items.length - 1} onClick={() => store.moveToolbarItem(index, index + 1)}>
                  下移
                </button>{' '}
                <button className="btn btn--small" onClick={() => store.removeToolbarItem(index)}>
                  移除
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' }}>
        <button className="btn" onClick={() => store.addToolbarSeparator(items.length)}>
          加分隔线
        </button>
        <button className="btn" onClick={() => store.resetToolbar()}>
          恢复默认
        </button>
      </div>

      {available.length > 0 && (
        <>
          <div className="settings__hint" style={{ marginTop: 14 }}>
            可固定的命令
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {available.map((def) => (
              <button key={def.id} className="btn btn--small" onClick={() => store.addToolbarItem(def.id)}>
                + {def.title}
              </button>
            ))}
          </div>
        </>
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
    /* 保存失败时不能把策略清空 —— 原来的 setPolicy(next) 在 next 是 undefined
     * 时会把用户刚设的规则抹掉。失败要说出来。 */
    if (!next) {
      setStatus('保存失败')
      return
    }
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
          <div className="settings__label">Git（可选）</div>
          <div className="settings__hint">
            装了 Git 之后，文件列表会显示每个文件的改动状态，顶栏显示当前分支。
            没装也不影响其它功能 —— 所以顶栏不会提示「找不到 git」。
          </div>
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
 * AI 助手设置 —— provider 插件市场。
 *
 * 之前这页要求用户在「内嵌任意 AI 界面」和「外部客户端（MCP）」之间选，还要自己
 * 复制 JSON 粘到别处。对不写代码的人是纯噪音。
 *
 * 现在只做一件事：**列出可接的 AI，点一下就装上**。
 * 每个 provider 是一份插件 JSON（examples/ai-providers/*.json，也能从插件源下载），
 * 它自己声明配置文件在哪、用什么格式 —— 某个工具改了格式，改那份 JSON 就行，
 * 不用发 Weave 的新版本。
 */
function AiTab() {
  const [providers, setProviders] = useState<ProviderRow[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null)
  const [advanced, setAdvanced] = useState(false)
  const [marketUrl, setMarketUrl] = useState('')
  const [marketOpen, setMarketOpen] = useState(false)
  /* 高级里的"手动配置"片段。以前这里写的是 `manualSnippet`（一个不存在的
   * 变量），所以那段永远显示「（读取中…）」—— tsc --noEmit 抓出来的。 */
  const manualSnippet = useManualSnippet()

  const refresh = async () => {
    if (!isElectron()) return
    const list = await window.weave?.ai?.list?.()
    setProviders((list as ProviderRow[]) ?? [])
  }

  useEffect(() => {
    void refresh()
  }, [])

  const run = async (id: string, action: 'install' | 'uninstall') => {
    setBusy(id)
    setNotice(null)
    try {
      const result =
        action === 'install'
          ? await window.weave?.ai?.install?.(id)
          : await window.weave?.ai?.uninstall?.(id)
      setNotice(
        result?.ok
          ? { text: result.message ?? '完成。', ok: true }
          : { text: result?.error ?? '操作失败。', ok: false },
      )
      await refresh()
    } finally {
      setBusy(null)
    }
  }

  const installFromUrl = async () => {
    const url = marketUrl.trim()
    if (!url) return
    setBusy('__market__')
    setNotice(null)
    try {
      const result = await window.weave?.ai?.installFromUrl?.(url)
      setNotice(
        result?.ok
          ? { text: result.message ?? '插件已安装。', ok: true }
          : { text: result?.error ?? '安装失败。', ok: false },
      )
      await refresh()
    } finally {
      setBusy(null)
    }
  }

  if (!isElectron()) {
    return <div className="settings__hint">浏览器原型里没有 AI 接入（需要桌面版的本地桥）。</div>
  }

  return (
    <>
      <div className="settings__row">
        <div>
          <div className="settings__label">让你的 AI 用上 Weave</div>
          <div className="settings__hint">
            点一下就装上对应的接入插件，然后重启那个 AI。装上之后，它就能读你在 Weave
            里打开的文件和网页，也能帮你整理文件夹。
          </div>
        </div>
      </div>

      {providers === null && <div className="settings__hint">正在读取可接入的 AI…</div>}

      {providers !== null && (
        <div className="settings__providers">
          {providers.map((provider) => {
            const canConnect = provider.format === 'dsh-bundle' ? provider.targetExists : true
            return (
              <div
                key={provider.id}
                className={`settings__provider${provider.connected ? ' settings__provider--on' : ''}`}
                data-provider={provider.id}
                data-connected={provider.connected ? 'true' : 'false'}
              >
                <div className="settings__providerhead">
                  <span className="settings__cardtitle">{provider.name}</span>
                  <span className="settings__tag">
                    {provider.connected ? '已接上' : provider.installed ? '已安装' : '未安装'}
                  </span>
                </div>
                <div className="settings__hint" style={{ marginBottom: 8 }}>
                  {provider.targetPath ? provider.targetPath : provider.note}
                </div>
                <div className="settings__cardactions">
                  {provider.connected ? (
                    <button
                      className="iconbtn"
                      disabled={busy === provider.id}
                      onClick={() => void run(provider.id, 'uninstall')}
                    >
                      {busy === provider.id ? '处理中…' : '断开'}
                    </button>
                  ) : (
                    <button
                      className="iconbtn iconbtn--accent"
                      disabled={busy === provider.id || !canConnect}
                      title={canConnect ? '' : '没找到这个工具的配置文件，可能还没装'}
                      onClick={() => void run(provider.id, 'install')}
                    >
                      {busy === provider.id ? '接入中…' : `连接 ${provider.name}`}
                    </button>
                  )}
                  {!canConnect && !provider.connected && (
                    <span className="settings__hint">没找到配置文件</span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {notice && (
        <div className={notice.ok ? 'settings__hint' : 'settings__warn'} role="status">
          {notice.text}
        </div>
      )}

      <div className="settings__sectionhead">
        <button className="iconbtn" onClick={() => setMarketOpen((value) => !value)}>
          {marketOpen ? '收起插件市场' : '插件市场'}
        </button>
        <button className="iconbtn" onClick={() => setAdvanced((value) => !value)}>
          {advanced ? '收起高级选项' : '高级选项'}
        </button>
      </div>

      {marketOpen && (
        <div className="settings__card">
          <div className="settings__cardtitle">从插件源安装</div>
          <p className="settings__cardbody">
            粘贴一个 provider 插件 JSON 的地址，Weave 会下载、校验、装进插件目录。
            插件源可以是任何人的仓库 —— 这也是「某个 AI 改了配置格式，改插件而不是改
            Weave」的落地方式。
          </p>
          <div className="settings__inline">
            <input
              className="settings__input"
              value={marketUrl}
              placeholder="https://…/ai-xxx.json"
              onChange={(event) => setMarketUrl(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void installFromUrl()
              }}
            />
            <button
              className="iconbtn iconbtn--accent"
              disabled={busy === '__market__'}
              onClick={() => void installFromUrl()}
            >
              {busy === '__market__' ? '安装中…' : '安装'}
            </button>
          </div>
        </div>
      )}

      {advanced && (
        <>
          <div className="settings__card">
            <div className="settings__cardtitle">手动配置（任何 MCP 客户端）</div>
            <p className="settings__cardbody">
              把下面这段加到你 AI 客户端的 MCP 配置里。用 Weave 自己的可执行文件当运行时，
              所以不用另外装 Node.js。
            </p>
            <pre className="settings__code">{manualSnippet ?? '（读取中…）'}</pre>
          </div>
          <AssistantModeRow />
        </>
      )}
    </>
  )
}

interface ProviderRow {
  id: string
  name: string
  version: string
  description: string
  format: string
  note: string
  restart: string
  source: 'builtin' | 'installed'
  installed: boolean
  targetPath: string | null
  targetExists: boolean
  connected: boolean
  invalid?: boolean
  errors?: string[]
}

/** 高级里的手动配置片段。 */
function useManualSnippet(): string {
  const [snippet, setSnippet] = useState('')
  useEffect(() => {
    if (!isElectron()) return
    void window.weave?.mcp?.config?.().then((config) => {
      if (!config) return
      setSnippet(
        mcpConfigSnippet(config.scriptPath, {
          command: config.runner?.command,
          env: config.runner?.env,
        }),
      )
    })
  }, [])
  return snippet
}

/**
 * 助手面板本身显示什么。
 *
 * 和"接上 AI"是两件事：接上是让外部 AI 能操作 Weave；这里是 Weave 右下的面板
 * 显示什么。所以它藏在高级里。
 */
function AssistantModeRow() {
  const state = useStoreSnapshot()
  return (
    <div className="settings__row">
      <div>
        <div className="settings__label">Weave 自己的助手面板</div>
        <div className="settings__hint">
          当前：{providerFor(state.assistantMode).label}。只影响右下角那个面板，不影响上面接上的 AI。
        </div>
      </div>
      <div className="settings__choices">
        <button className="iconbtn" onClick={() => store.setAssistantProvider('mock')}>
          演示
        </button>
        <button className="iconbtn" onClick={() => store.setAssistantProvider('null')}>
          关闭
        </button>
      </div>
    </div>
  )
}
