import { useEffect, useMemo, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { GROUPS, type PermissionGroup } from '../core/permissions'
import { SHORTCUTS, findConflicts } from '../core/shortcuts'
import { isElectron } from '../core/fs-bridge'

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
  const [tab, setTab] = useState<'appearance' | 'permissions' | 'shortcuts' | 'network'>('appearance')

  if (!state.settingsOpen) return null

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
              ['appearance', '外观'],
              ['permissions', '权限'],
              ['shortcuts', '快捷键'],
              ['network', '网络'],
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
          {tab === 'appearance' && <AppearanceTab />}
          {tab === 'permissions' && <PermissionsTab />}
          {tab === 'shortcuts' && <ShortcutsTab />}
          {tab === 'network' && <NetworkTab />}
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
