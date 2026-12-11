import { useEffect, useRef, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { validateAlias } from '../state/aliases'

/**
 * 起别名的对话框。
 *
 * 和"重命名"分开，因为语义完全不同：
 *   - 重命名改的是**磁盘上那个文件**，工程里的引用会断
 *   - 别名只改**显示**，复制路径、拖拽、打开拿到的还是真路径
 *
 * 所以对话框里必须把这一点说清楚，否则用户会以为自己在重命名。
 */
export default function AliasDialog() {
  const state = useStoreSnapshot()
  const [text, setText] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const target = state.aliasTarget

  useEffect(() => {
    if (!target) return
    setText(state.aliases.aliases[target] ?? '')
    // 等一帧再聚焦，否则输入框还没挂上
    const timer = setTimeout(() => inputRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [target, state.aliases.aliases])

  if (!target) return null

  const check = validateAlias(text)
  const exists = Boolean(state.aliases.aliases[target]) && state.aliases.aliases[target] === text.trim()

  const save = () => {
    if (!check.ok) return
    store.setAlias(target, text)
    store.setAliasTarget(null)
  }

  return (
    <div className="aliasdialog" role="dialog" aria-label="起别名">
      <div className="aliasdialog__scrim" onClick={() => store.setAliasTarget(null)} />
      <div className="aliasdialog__panel">
        <div className="aliasdialog__title">起别名</div>
        <div className="aliasdialog__path" title={target}>
          {target}
        </div>
        <input
          ref={inputRef}
          className="aliasdialog__input"
          value={text}
          placeholder="更好记的名字，例如：甲方合同"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') store.setAliasTarget(null)
            if (event.key === 'Enter') save()
          }}
          aria-label="别名"
        />
        {!check.ok && <div className="aliasdialog__error">{check.reason}</div>}
        <div className="aliasdialog__note">
          别名只影响显示。复制路径、拖拽、打开用的仍然是真实路径 —— 工程里的引用不会断。
        </div>
        <div className="aliasdialog__actions">
          {exists && (
            <button className="btn" onClick={() => { store.clearAlias(target); store.setAliasTarget(null) }}>
              取消别名
            </button>
          )}
          <button className="btn" onClick={() => store.setAliasTarget(null)}>
            取消
          </button>
          <button className="btn btn--primary" onClick={save} disabled={!check.ok}>
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
