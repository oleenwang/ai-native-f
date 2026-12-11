import { useEffect, useMemo, useRef, useState } from 'react'
import { store, useStoreSnapshot } from '../state/store'
import { listDirectory, renameEntry } from '../core/fs-bridge'
import { XIcon } from './icons'

/**
 * 批量重命名。
 *
 * 这个对话框的核心不是输入框有多少，而是"提交前先看结果"：所有模式都先算出
 * 一份计划（新名字、冲突、合法性和**执行顺序**），再一次性提交。计划本身在
 * electron/rename-plan.cjs 里，是纯函数，所以能脱离界面单测（verify-rename）。
 *
 * 三种模式共用一个预览：编号按勾选顺序取，所以先点谁后点谁，一眼就能看出来。
 */

// Vite 只对 node_modules 里的 CJS 做转换，所以这份纯逻辑用副作用导入让它执行，
// 再从 globalThis 取；Node 侧（verify-rename.mjs）require 的是同一个文件。
import '../../electron/rename-plan.cjs'

type Mode = 'replace' | 'template' | 'regex'
type CaseMode = 'keep' | 'lower' | 'upper' | 'title'

type Step =
  | { kind: 'replace'; find: string; replace: string }
  | { kind: 'case'; mode: 'upper' | 'lower' | 'title' }
  | { kind: 'trim' }
  | { kind: 'insert'; text: string; at: 'start' | 'end' }
  | { kind: 'number'; start: number; pad: number; separator: string }

interface PlanItem {
  from: string
  to: string
  path: string
  error: string | null
  conflict: boolean
  changed: boolean
  index: number
  position: number
}

interface PlanConflict {
  kind: 'duplicate' | 'exists'
  message: string
}

interface PlanWarning {
  kind: string
  message: string
}

interface RenamePlan {
  ok: boolean
  plan: PlanItem[]
  conflicts: PlanConflict[]
  warnings: PlanWarning[]
  order: { from: string; to: string; path: string; index: number }[]
  summary: { total: number; changed: number; errors: number; conflicts: number }
}

interface RenamePlanApi {
  planRename(files: string[], options?: Record<string, unknown>): RenamePlan
  isSafeName(name: string): boolean
}

declare global {
  // eslint-disable-next-line no-var
  var WeaveRenamePlan: RenamePlanApi
}

const PLAN = globalThis.WeaveRenamePlan

const TABS: { id: Mode; label: string }[] = [
  { id: 'replace', label: '查找替换' },
  { id: 'template', label: '模板' },
  { id: 'regex', label: '正则' },
]

const PLACEHOLDERS: { token: string; hint: string }[] = [
  { token: '{name}', hint: '主干（去扩展名）' },
  { token: '{ext}', hint: '扩展名，自带点（.jpg）' },
  { token: '{index}', hint: '编号' },
  { token: '{index:03}', hint: '编号补零到 3 位' },
  { token: '{date}', hint: '今天 YYYYMMDD' },
  { token: '{parent}', hint: '上级目录名' },
]

const CASE_OPTIONS: { value: CaseMode; label: string }[] = [
  { value: 'keep', label: '保持原样' },
  { value: 'lower', label: '转小写' },
  { value: 'upper', label: '转大写' },
  { value: 'title', label: '首字母大写' },
]

interface Props {
  onClose: () => void
}

export default function RenameDialog({ onClose }: Props) {
  const state = useStoreSnapshot()
  const pane = state.panes.find((p) => p.id === state.activePaneId)
  const selected = pane?.files?.selected ?? []
  const dir = pane?.files?.path ?? ''

  const [mode, setMode] = useState<Mode>('replace')
  const [steps, setSteps] = useState<Step[]>([{ kind: 'replace', find: '', replace: '' }])
  const [pattern, setPattern] = useState('{name}_{index:03}')
  const [indexStart, setIndexStart] = useState(1)
  const [indexStep, setIndexStep] = useState(1)
  const [keepExtension, setKeepExtension] = useState(true)
  const [caseMode, setCaseMode] = useState<CaseMode>('keep')
  const [regexFind, setRegexFind] = useState('')
  const [regexReplace, setRegexReplace] = useState('')
  const [applying, setApplying] = useState(false)

  /* 目录里已经有哪些名字：判断"目标已存在"必须有它，否则计划会以为目录是空的。 */
  const [existing, setExisting] = useState<string[]>([])
  useEffect(() => {
    let cancelled = false
    if (!dir) {
      setExisting([])
      return
    }
    void listDirectory(dir).then((result) => {
      if (cancelled || !result.ok) return
      setExisting(result.entries.map((entry) => entry.name))
    })
    return () => {
      cancelled = true
    }
  }, [dir, state.fsRevision])

  /* 选中项顺序 = 编号顺序。路径进计划，名字由计划层自己拆。 */
  const files = selected

  const options = useMemo(() => {
    const shared = { existing, baseDir: dir }
    if (mode === 'template') return { ...shared, pattern, indexStart, indexStep, keepExtension, caseMode }
    if (mode === 'regex') return { ...shared, find: regexFind, replace: regexReplace, isRegex: true, keepExtension, caseMode }
    return { ...shared, steps }
  }, [mode, existing, dir, pattern, indexStart, indexStep, keepExtension, caseMode, regexFind, regexReplace, steps])

  const preview = useMemo<RenamePlan>(() => {
    if (!PLAN) {
      return {
        ok: false,
        plan: [],
        conflicts: [],
        warnings: [{ kind: 'missing-module', message: 'rename-plan.cjs 未加载，无法预览' }],
        order: [],
        summary: { total: 0, changed: 0, errors: 0, conflicts: 0 },
      }
    }
    return PLAN.planRename(files, options)
  }, [files, options])

  const blockers = useMemo(() => {
    const list: string[] = []
    if (preview.summary.errors) list.push(`${preview.summary.errors} 项目标名不合法`)
    for (const conflict of preview.conflicts.slice(0, 2)) list.push(conflict.message)
    if (preview.conflicts.length > 2) list.push(`…还有 ${preview.conflicts.length - 2} 项冲突`)
    const cycle = preview.warnings.find((warning) => warning.kind === 'cycle')
    if (cycle) list.push(cycle.message)
    return list
  }, [preview])

  const canApply = preview.ok && preview.summary.changed > 0 && !applying

  const apply = async () => {
    if (!canApply) return
    setApplying(true)
    try {
      let done = 0
      const failures: string[] = []
      // 按计划给的顺序执行：A→B、B→C 这类链里，顺序错了就是互相覆盖。
      for (const step of preview.order) {
        const result = await renameEntry(step.path, step.to)
        if (result.ok) done += 1
        else failures.push(`${step.from}：${result.error ?? '未知错误'}`)
      }
      if (failures.length) {
        store.showToast(`已重命名 ${done} 项，${failures.length} 项失败：${failures[0]}`, 'warn')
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

  const patternInput = useRef<HTMLInputElement>(null)
  const insertPlaceholder = (token: string) => {
    setPattern((current) => current + token)
    patternInput.current?.focus()
  }

  const updateStep = (index: number, patch: Partial<Step>) => {
    setSteps((current) => current.map((step, i) => (i === index ? ({ ...step, ...patch } as Step) : step)))
  }

  return (
    <div className="palette__scrim" onMouseDown={onClose}>
      <div
        className="palette"
        style={{ width: 'min(760px, 94vw)', maxHeight: '78vh' }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="assistant__header" style={{ borderBottom: '1px solid var(--wg-border)' }}>
          <span className="assistant__title">批量重命名</span>
          <span style={{ color: 'var(--wg-text-faint)', fontSize: 12 }}>
            {preview.summary.total} 项 · 编号按选中顺序 · 先看结果，再执行
          </span>
          <div style={{ flex: 1 }} />
          <button className="iconbtn" onClick={onClose}>
            <XIcon size={13} />
          </button>
        </div>

        <div style={{ display: 'flex', gap: 4, padding: '8px 14px 0', alignItems: 'center' }}>
          {TABS.map((tab) => {
            const active = mode === tab.id
            return (
              <button
                key={tab.id}
                className="iconbtn"
                onClick={() => setMode(tab.id)}
                style={{
                  height: 26,
                  padding: '0 12px',
                  color: active ? 'var(--wg-text)' : 'var(--wg-text-muted)',
                  background: active ? 'var(--wg-bg-active)' : 'transparent',
                  borderBottom: `2px solid ${active ? 'var(--wg-accent)' : 'transparent'}`,
                  borderRadius: 'var(--wg-radius-sm) var(--wg-radius-sm) 0 0',
                }}
              >
                {tab.label}
              </button>
            )
          })}
        </div>

        <div style={{ padding: '10px 14px', overflow: 'auto' }}>
          {files.length === 0 ? (
            <div className="hint">
              先在窗格里选中文件（Ctrl+单击可多选）。
              <br />
              批量重命名会先算出每个文件的新名字、冲突和执行顺序，确认无误后再一次性提交。
            </div>
          ) : (
            <>
              {mode === 'replace' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="hint">从上往下依次作用在主干上（扩展名不参与，避免把 .jpg 一起替换掉）。</div>
                  {steps.map((step, index) => (
                    <div key={index} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <select
                        className="location__input"
                        style={{ width: 96 }}
                        value={step.kind}
                        onChange={(event) => {
                          const kind = event.target.value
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
                          setSteps((current) => current.map((item, i) => (i === index ? next : item)))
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
                            onChange={(event) => updateStep(index, { find: event.target.value })}
                          />
                          <input
                            className="location__input"
                            placeholder="替换为"
                            value={step.replace}
                            onChange={(event) => updateStep(index, { replace: event.target.value })}
                          />
                        </>
                      )}
                      {step.kind === 'case' && (
                        <select
                          className="location__input"
                          style={{ width: 120 }}
                          value={step.mode}
                          onChange={(event) => updateStep(index, { mode: event.target.value as never })}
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
                            onChange={(event) => updateStep(index, { text: event.target.value })}
                          />
                          <select
                            className="location__input"
                            style={{ width: 90 }}
                            value={step.at}
                            onChange={(event) => updateStep(index, { at: event.target.value as never })}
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
                            style={{ width: 68 }}
                            type="number"
                            value={step.start}
                            onChange={(event) => updateStep(index, { start: Number(event.target.value) })}
                          />
                          <span className="hint">起 · 位数</span>
                          <input
                            className="location__input"
                            style={{ width: 56 }}
                            type="number"
                            value={step.pad}
                            onChange={(event) => updateStep(index, { pad: Number(event.target.value) })}
                          />
                          <input
                            className="location__input"
                            style={{ width: 56 }}
                            value={step.separator}
                            onChange={(event) => updateStep(index, { separator: event.target.value })}
                          />
                        </>
                      )}

                      <button
                        className="iconbtn"
                        title="删除这一步"
                        onClick={() => setSteps((current) => current.filter((_, i) => i !== index))}
                      >
                        <XIcon size={13} />
                      </button>
                    </div>
                  ))}

                  <div>
                    <button
                      className="iconbtn"
                      onClick={() => setSteps((current) => [...current, { kind: 'replace', find: '', replace: '' }])}
                    >
                      + 添加步骤
                    </button>
                  </div>
                </div>
              )}

              {mode === 'template' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <input
                    ref={patternInput}
                    className="location__input"
                    style={{ width: '100%', fontFamily: 'var(--wg-font-mono)' }}
                    value={pattern}
                    onChange={(event) => setPattern(event.target.value)}
                    placeholder="{name}_{index:03}"
                  />
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    <span className="hint">可用占位符：</span>
                    {PLACEHOLDERS.map((item) => (
                      <button
                        key={item.token}
                        className="iconbtn"
                        title={item.hint}
                        style={{
                          height: 22,
                          fontFamily: 'var(--wg-font-mono)',
                          color: 'var(--wg-accent)',
                          border: '1px solid var(--wg-border)',
                        }}
                        onClick={() => insertPlaceholder(item.token)}
                      >
                        {item.token}
                      </button>
                    ))}
                  </div>
                  <div className="hint">
                    {PLACEHOLDERS.map((item) => `${item.token} ${item.hint}`).join(' · ')}
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <label className="hint">
                      起始编号
                      <input
                        className="location__input"
                        style={{ width: 64, marginLeft: 6 }}
                        type="number"
                        value={indexStart}
                        onChange={(event) => setIndexStart(Number(event.target.value))}
                      />
                    </label>
                    <label className="hint">
                      步长
                      <input
                        className="location__input"
                        style={{ width: 56, marginLeft: 6 }}
                        type="number"
                        value={indexStep}
                        onChange={(event) => setIndexStep(Number(event.target.value))}
                      />
                    </label>
                    <CaseSelect value={caseMode} onChange={setCaseMode} />
                    <KeepExtension checked={keepExtension} onChange={setKeepExtension} />
                  </div>
                </div>
              )}

              {mode === 'regex' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="location__input"
                      placeholder="正则（只作用于主干）"
                      value={regexFind}
                      onChange={(event) => setRegexFind(event.target.value)}
                    />
                    <input
                      className="location__input"
                      placeholder="替换为（支持 $1）"
                      value={regexReplace}
                      onChange={(event) => setRegexReplace(event.target.value)}
                    />
                  </div>
                  <div className="hint">
                    默认全局匹配（g）；只改主干、不动扩展名。写错正则不会崩，会逐行标红说明原因。
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <CaseSelect value={caseMode} onChange={setCaseMode} />
                    <KeepExtension checked={keepExtension} onChange={setKeepExtension} />
                  </div>
                </div>
              )}

              {preview.warnings.length > 0 && (
                <div
                  style={{
                    marginTop: 12,
                    padding: '6px 8px',
                    border: '1px solid var(--wg-warn)',
                    borderRadius: 'var(--wg-radius-sm)',
                    color: 'var(--wg-warn)',
                    fontSize: 12,
                    lineHeight: 1.6,
                  }}
                >
                  {preview.warnings.map((warning, index) => (
                    <div key={index}>{warning.message}</div>
                  ))}
                </div>
              )}

              <div style={{ borderTop: '1px solid var(--wg-border)', marginTop: 12, paddingTop: 8 }}>
                <div
                  style={{
                    display: 'flex',
                    gap: 10,
                    paddingBottom: 4,
                    fontFamily: 'var(--wg-font-mono)',
                    fontSize: 11,
                    color: 'var(--wg-text-faint)',
                  }}
                >
                  <span style={{ width: 26 }}>序号</span>
                  <span style={{ flex: 1 }}>原名</span>
                  <span style={{ width: 12 }} />
                  <span style={{ flex: 1 }}>新名</span>
                </div>

                <div style={{ maxHeight: 232, overflow: 'auto' }}>
                  {preview.plan.map((row) => {
                    const bad = Boolean(row.error) || row.conflict
                    const same = !row.changed
                    return (
                      <div
                        key={row.path}
                        style={{
                          display: 'flex',
                          gap: 10,
                          alignItems: 'baseline',
                          padding: '3px 0',
                          fontSize: 12,
                          fontFamily: 'var(--wg-font-mono)',
                          background: bad ? 'var(--wg-bg-sunken)' : 'transparent',
                        }}
                      >
                        <span style={{ width: 26, color: 'var(--wg-text-faint)' }}>#{row.index}</span>
                        <span
                          style={{
                            flex: 1,
                            color: 'var(--wg-text-faint)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {row.from}
                        </span>
                        <span style={{ width: 12, color: 'var(--wg-text-faint)' }}>→</span>
                        <span
                          style={{
                            flex: 1,
                            color: bad ? 'var(--wg-danger)' : same ? 'var(--wg-text-muted)' : 'var(--wg-accent)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {row.to || '（空）'}
                        </span>
                        {bad && (
                          <span
                            style={{
                              maxWidth: 220,
                              color: 'var(--wg-danger)',
                              fontSize: 11,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={row.error ?? '目标名与别的项冲突'}
                          >
                            {row.error ?? '冲突'}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            gap: 10,
            alignItems: 'center',
            padding: '10px 14px',
            borderTop: '1px solid var(--wg-border)',
          }}
        >
          <span
            className="hint"
            style={{ flex: 1, color: blockers.length ? 'var(--wg-danger)' : 'var(--wg-text-faint)' }}
          >
            {files.length === 0
              ? '未选中文件'
              : blockers.length
                ? `无法执行：${blockers.join('；')}`
                : preview.summary.changed === 0
                  ? '没有需要改名的项'
                  : `将重命名 ${preview.summary.changed} 项，按 ${preview.order.length} 步安全顺序执行`}
          </span>
          <button className="iconbtn" onClick={onClose}>
            取消
          </button>
          <button className="iconbtn iconbtn--accent" disabled={!canApply} onClick={() => void apply()}>
            {applying ? '处理中…' : '执行'}
          </button>
        </div>
      </div>
    </div>
  )
}

function CaseSelect({ value, onChange }: { value: CaseMode; onChange: (value: CaseMode) => void }) {
  return (
    <select
      className="location__input"
      style={{ width: 120 }}
      value={value}
      onChange={(event) => onChange(event.target.value as CaseMode)}
    >
      {CASE_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  )
}

function KeepExtension({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="hint" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      保留扩展名
    </label>
  )
}
