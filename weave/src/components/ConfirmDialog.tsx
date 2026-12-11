import { useStoreSnapshot, store, type ConfirmDecision } from '../state/store'
import { groupSpec } from '../core/permissions'
import type { PermissionGroup } from '../core/types'
import { XIcon } from './icons'
import {
  PREVIEW_LIMIT,
  describeChange,
  emptyChangesNote,
} from '../core/contract'

/**
 * Permission confirmation.
 *
 * Mirrors the reference implementation's rule that a risky action is shown as
 * a plan before it runs, and that the prompt names the requesting group so the
 * user knows which switch to flip if it wants to stop asking.
 *
 * 从"一句话 + 三个按钮"升级成"一句话 + 结果清单 + 三个按钮"（见 docs/ops-preview.md）：
 * 改动逐条列出、警告单独一段、预演不出来时如实说明，而不是显示空清单装作没事。
 */
export default function ConfirmDialog() {
  const state = useStoreSnapshot()
  const pending = state.pendingConfirm
  if (!pending) return null

  const group = groupSpec(pending.group as PermissionGroup)
  // 只有拿到具体路径才给"这个文件夹"的选项：不知道作用在哪就不要假装知道。
  const folder = pending.path
  // 预演快照在请求确认之前就算好了：这张卡展示的就是用户实际看到的承诺，
  // 执行后 App 会拿同一份快照比对结果（ActionResult.divergence）。
  const preview = pending.preview
  const hasArgs = Object.keys(pending.args).length > 0

  return (
    <div className="palette__scrim" onMouseDown={() => store.resolveConfirm({ allow: false })}>
      <div
        className="palette confirm"
        style={{ width: 'min(560px, 92vw)' }}
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="confirm__head">
          <span className="confirm__title">{pending.title}</span>
          <button className="iconbtn" onClick={() => store.resolveConfirm({ allow: false })} aria-label="取消">
            <XIcon size={13} />
          </button>
        </div>

        <div className="confirm__body">
          <div className="confirm__reason">{pending.reason}</div>

          {preview && (
            <div className="confirm__preview">
              {preview.unavailable ? (
                // 预演不出来就说「无法预演」并给原因。空清单被当成"没问题"是最坏的情况。
                <div className="confirm__unavailable" style={{ color: 'var(--wg-text-muted)' }}>
                  无法预演：{preview.unavailable}
                </div>
              ) : (
                <>
                  {preview.changes.length > 0 ? (
                    <div className="confirm__changes">
                      <div className="confirm__changeshead" style={{ color: 'var(--wg-text-muted)' }}>
                        这个操作会产生 {preview.changes.length} 项改动：
                      </div>
                      {preview.changes.slice(0, PREVIEW_LIMIT).map((change, index) => (
                        <div
                          key={`${index}-${change.kind}`}
                          className="confirm__change"
                          style={{
                            fontFamily: 'var(--wg-font-mono)',
                            fontSize: 12,
                            lineHeight: 1.7,
                            color: 'var(--wg-text)',
                            wordBreak: 'break-all',
                          }}
                        >
                          {describeChange(change)}
                        </div>
                      ))}
                      {preview.changes.length > PREVIEW_LIMIT && (
                        <div
                          className="confirm__change confirm__change--more"
                          style={{ fontSize: 11, color: 'var(--wg-text-faint)' }}
                        >
                          还有 {preview.changes.length - PREVIEW_LIMIT} 条
                        </div>
                      )}
                    </div>
                  ) : (
                    // 空清单 + 有警告时不能显示"没有改动"：警告本身就是结果。
                    <div className="confirm__changes-empty" style={{ color: 'var(--wg-text-muted)' }}>
                      {emptyChangesNote(preview)}
                    </div>
                  )}

                  {preview.warnings.length > 0 && (
                    <div className="confirm__warnings" style={{ marginTop: 8 }}>
                      {preview.warnings.map((warning, index) => (
                        <div
                          key={index}
                          className="confirm__warning"
                          style={{
                            color: 'var(--wg-warn)',
                            fontSize: 12,
                            lineHeight: 1.6,
                            display: 'flex',
                            gap: 6,
                          }}
                        >
                          <span aria-hidden="true">⚠</span>
                          <span>{warning}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* 没有预演的动作仍然显示原始参数：这是老界面的信息量，不要因为升级确认卡丢掉。 */}
          {!preview && hasArgs && <pre className="confirm__args">{JSON.stringify(pending.args, null, 2)}</pre>}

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
          files / submit 这类不可逆的分组不给「一直允许」。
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
