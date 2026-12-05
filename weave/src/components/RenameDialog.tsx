import { useMemo, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { basename, joinPath } from '../core/location'
import { renameEntry } from '../core/fs-bridge'

/**
 * Batch rename preview.
 *
 * The point of this dialog is the reference implementation's "show the result
 * before you commit" rule: every step composes into one preview table, and
 * nothing touches disk until the user confirms.
 */

type Step =
  | { kind: 'replace'; find: string; replace: string }
  | { kind: 'case'; mode: 'upper' | 'lower' | 'title' }
  | { kind: 'trim' }
  | { kind: 'insert'; text: string; at: 'start' | 'end' }
  | { kind: 'number'; start: number; pad: number; separator: string }

interface Props {
  onClose: () => void
}

function splitName(name: string): { stem: string; ext: string } {
  const index = name.lastIndexOf('.')
  if (index <= 0) return { stem: name, ext: '' }
  return { stem: name.slice(0, index), ext: name.slice(index) }
}

function applySteps(name: string, steps: Step[], index: number): string {
  let { stem, ext } = splitName(name)

  for (const step of steps) {
    switch (step.kind) {
      case 'replace':
        if (step.find) stem = stem.split(step.find).join(step.replace)
        break
      case 'case':
        if (step.mode === 'upper') stem = stem.toUpperCase()
        else if (step.mode === 'lower') stem = stem.toLowerCase()
        else stem = stem.replace(/\b\w/g, (c) => c.toUpperCase())
        break
      case 'trim':
        stem = stem.trim().replace(/\s+/g, ' ')
        break
      case 'insert':
        stem = step.at === 'start' ? step.text + stem : stem + step.text
        break
      case 'number': {
        const n = String(step.start + index).padStart(step.pad, '0')
        stem = `${stem}${step.separator}${n}`
        break
      }
    }
  }

  return stem + ext
}

export default function RenameDialog({ onClose }: Props) {
  const state = useStoreSnapshot()
  const pane = state.panes.find((p) => p.id === state.activePaneId)
  const selected = pane?.files?.selected ?? []
  const dir = pane?.files?.path ?? ''

  const [steps, setSteps] = useState<Step[]>([{ kind: 'replace', find: '', replace: '' }])

  const targets = selected.length
    ? selected.map((path) => basename(path))
    : []

  const preview = useMemo(
    () => targets.map((name, index) => ({ from: name, to: applySteps(name, steps, index) })),
    [targets, steps],
  )

  const updateStep = (index: number, patch: Partial<Step>) => {
    setSteps((current) => current.map((step, i) => (i === index ? ({ ...step, ...patch } as Step) : step)))
  }

  const [applying, setApplying] = useState(false)

  const apply = async () => {
    setApplying(true)
    try {
      let done = 0
      const failures: string[] = []
      for (let i = 0; i < selected.length; i += 1) {
        const to = preview[i]?.to
        if (!to || to === preview[i]?.from) continue
        const result = await renameEntry(selected[i], to)
        if (result.ok) done += 1
        else failures.push(`${preview[i].from}: ${result.error}`)
      }
      if (failures.length) {
        store.showToast(`重命名 ${done} 项，${failures.length} 项失败：${failures[0]}`, 'warn')
      } else if (done === 0) {
        store.showToast('没有需要改名的项')
      } else {
        store.showToast(`已重命名 ${done} 项`)
      }
      store.refresh()
      onClose()
    } finally {
      setApplying(false)
    }
  }

  return (
    <div className="palette__scrim" onMouseDown={onClose}>
      <div
        className="palette"
        style={{ width: 'min(680px, 92vw)', maxHeight: '72vh' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="assistant__header" style={{ borderBottom: '1px solid var(--wg-border)' }}>
          <span className="assistant__title">批量重命名</span>
          <span style={{ color: 'var(--wg-text-faint)', fontSize: 11.5 }}>
            {targets.length} 项 · 先看结果，再点应用
          </span>
          <div style={{ flex: 1 }} />
          <button className="iconbtn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div style={{ padding: '10px 14px', overflow: 'auto' }}>
          {targets.length === 0 ? (
            <div className="hint">
              先在窗格里选中文件（Ctrl+单击可多选）。
              <br />
              批量重命名会组合查找替换、大小写、清理、插入和编号，并在提交前逐项预览。
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
                {steps.map((step, index) => (
                  <div key={index} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <select
                      className="location__input"
                      style={{ width: 96 }}
                      value={step.kind}
                      onChange={(e) => {
                        const kind = e.target.value
                        const next: Step =
                          kind === 'replace'
                            ? { kind: 'replace', find: '', replace: '' }
                            : kind === 'case'
                              ? { kind: 'case', mode: 'lower' }
                              : kind === 'trim'
                                ? { kind: 'trim' }
                                : kind === 'insert'
                                  ? { kind: 'insert', text: '_', at: 'end' }
                                  : { kind: 'number', start: 1, pad: 2, separator: '-' }
                        setSteps((c) => c.map((s, i) => (i === index ? next : s)))
                      }}
                    >
                      <option value="replace">查找替换</option>
                      <option value="case">大小写</option>
                      <option value="trim">清理空白</option>
                      <option value="insert">插入</option>
                      <option value="number">编号</option>
                    </select>

                    {step.kind === 'replace' && (
                      <>
                        <input
                          className="location__input"
                          placeholder="查找"
                          value={step.find}
                          onChange={(e) => updateStep(index, { find: e.target.value })}
                        />
                        <input
                          className="location__input"
                          placeholder="替换为"
                          value={step.replace}
                          onChange={(e) => updateStep(index, { replace: e.target.value })}
                        />
                      </>
                    )}
                    {step.kind === 'case' && (
                      <select
                        className="location__input"
                        value={step.mode}
                        onChange={(e) => updateStep(index, { mode: e.target.value as never })}
                      >
                        <option value="lower">转小写</option>
                        <option value="upper">转大写</option>
                        <option value="title">首字母大写</option>
                      </select>
                    )}
                    {step.kind === 'trim' && (
                      <span className="hint" style={{ flex: 1 }}>
                        去掉首尾空白，连续空格合并为一个
                      </span>
                    )}
                    {step.kind === 'insert' && (
                      <>
                        <input
                          className="location__input"
                          value={step.text}
                          onChange={(e) => updateStep(index, { text: e.target.value })}
                        />
                        <select
                          className="location__input"
                          style={{ width: 90 }}
                          value={step.at}
                          onChange={(e) => updateStep(index, { at: e.target.value as never })}
                        >
                          <option value="end">末尾</option>
                          <option value="start">开头</option>
                        </select>
                      </>
                    )}
                    {step.kind === 'number' && (
                      <>
                        <input
                          className="location__input"
                          style={{ width: 70 }}
                          type="number"
                          value={step.start}
                          onChange={(e) => updateStep(index, { start: Number(e.target.value) })}
                        />
                        <span className="hint">起 · 位数</span>
                        <input
                          className="location__input"
                          style={{ width: 60 }}
                          type="number"
                          value={step.pad}
                          onChange={(e) => updateStep(index, { pad: Number(e.target.value) })}
                        />
                        <input
                          className="location__input"
                          style={{ width: 60 }}
                          value={step.separator}
                          onChange={(e) => updateStep(index, { separator: e.target.value })}
                        />
                      </>
                    )}

                    <button
                      className="iconbtn"
                      title="删除这一步"
                      onClick={() => setSteps((c) => c.filter((_, i) => i !== index))}
                    >
                      ✕
                    </button>
                  </div>
                ))}

                <div>
                  <button
                    className="iconbtn"
                    onClick={() =>
                      setSteps((c) => [...c, { kind: 'replace', find: '', replace: '' }])
                    }
                  >
                    + 添加步骤
                  </button>
                </div>
              </div>

              <div style={{ borderTop: '1px solid var(--wg-border)', paddingTop: 8 }}>
                {preview.map((row, index) => (
                  <div
                    key={index}
                    style={{
                      display: 'flex',
                      gap: 10,
                      padding: '3px 0',
                      fontSize: 12,
                      fontFamily: 'var(--wg-font-mono)',
                    }}
                  >
                    <span style={{ flex: 1, color: 'var(--wg-text-faint)' }}>{row.from}</span>
                    <span style={{ color: 'var(--wg-text-faint)' }}>→</span>
                    <span style={{ flex: 1, color: row.from === row.to ? 'var(--wg-text-muted)' : 'var(--wg-accent)' }}>
                      {row.to}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            gap: 8,
            justifyContent: 'flex-end',
            padding: '10px 14px',
            borderTop: '1px solid var(--wg-border)',
          }}
        >
          <button className="iconbtn" onClick={onClose}>
            取消
          </button>
          <button
            className="iconbtn iconbtn--accent"
            disabled={targets.length === 0 || applying}
            onClick={() => void apply()}
          >
            {applying ? '处理中…' : '应用'}
          </button>
        </div>
      </div>
    </div>
  )
}
