import { useStoreSnapshot, store, type ConfirmDecision } from '../state/store'
import { groupSpec } from '../core/permissions'
import type { PermissionGroup } from '../core/types'

/**
 * Permission confirmation.
 *
 * Mirrors the reference implementation's rule that a risky action is shown as
 * a plan before it runs, and that the prompt names the requesting group so the
 * user knows which switch to flip if they want it to stop asking.
 */
export default function ConfirmDialog() {
  const state = useStoreSnapshot()
  const pending = state.pendingConfirm
  if (!pending) return null

  const group = groupSpec(pending.group as PermissionGroup)
  // 只有拿到具体路径才给"这个文件夹"的选项：不知道作用在哪就不要假装知道。
  const folder = pending.path

  return (
    <div className="palette__scrim" onMouseDown={() => store.resolveConfirm(false)}>
      <div
        className="palette confirm"
        style={{ width: 'min(520px, 92vw)' }}
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="confirm__head">
          <span className="confirm__title">{pending.title}</span>
          <button className="iconbtn" onClick={() => store.resolveConfirm(false)} aria-label="取消">
            ✕
          </button>
        </div>

        <div className="confirm__body">
          <div className="confirm__reason">{pending.reason}</div>

          {Object.keys(pending.args).length > 0 && (
            <pre className="confirm__args">{JSON.stringify(pending.args, null, 2)}</pre>
          )}

          <div className="confirm__note">
            <span className="palette__group">{group.label}</span>
            <span className="hint" style={{ marginLeft: 8 }}>
              {group.showsPlan ? '这一组每次都会先显示计划' : '你可以在「设置 → 权限」里调整'}
            </span>
          </div>
        </div>

        {/*
          三档授权。只有中间那档是新增的，但它是关键：没有它，AI 做十步操作就要
          弹十次卡，用户会闭眼点同意 —— 那是更差的安全性。
          iles / submit 这类不可逆的分组不给「一直允许」。
        */}
        <div className="confirm__actions confirm__actions--stack">
          <button
            className="iconbtn"
            onClick={() => store.resolveConfirm({ allow: false })}
          >
            取消
          </button>
          <button
            className="iconbtn iconbtn--accent"
            onClick={() => store.resolveConfirm({ allow: true, scope: 'once' })}
          >
            只这一次
          </button>
          {folder && (
            <button
              className="iconbtn"
              onClick={() =>
                store.resolveConfirm({
                  allow: true,
                  scope: 'folder',
                  folder,
                  minutes: 30,
                })
              }
              title={`这个目录：${folder}`}
            >
              这个文件夹 · 30 分钟
            </button>
          )}
          {folder && pending.allowAlwaysAllow && (
            <button
              className="iconbtn"
              onClick={() =>
                store.resolveConfirm({
                  allow: true,
                  scope: 'folder',
                  folder,
                  minutes: null,
                })
              }
              title={`这个目录：${folder}`}
            >
              这个文件夹 · 一直
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
