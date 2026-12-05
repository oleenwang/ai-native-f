import { useStoreSnapshot, store } from '../state/store'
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

        <div className="confirm__actions">
          <button className="iconbtn" onClick={() => store.resolveConfirm(false)}>
            取消
          </button>
          <button className="iconbtn iconbtn--accent" onClick={() => store.resolveConfirm(true)}>
            允许这次
          </button>
        </div>
      </div>
    </div>
  )
}
