// Capture pipeline: declarative rules that can be replayed.
//
// A traditional scraper hard-codes its selectors in code, so every site change
// means editing and redeploying. Here a rule is a JSON file in a user-visible
// folder: an assistant can read it, propose a change, and the user can diff it.
// That is the actual payoff of pairing a browser with an agent.
//
// Rule shape:
//   {
//     "id": "plans",                        // derived from the filename
//     "name": "套餐列表",
//     "url": "https://example.com/plans",
//     "extract": { "kind": "table" }
//              | { "kind": "records", "root": ".card", "fields": { ... } },
//     "output": { "format": "csv" | "jsonl", "name": "plans" }
//   }

const fs = require('node:fs')
const path = require('node:path')

const browserDriver = require('./browser-driver.cjs')
const fsService = require('./fs-service.cjs')
const audit = require('./audit-log.cjs')
const { toCsv, toJsonl } = require('./page-extract.cjs')

function rulesDir() {
  const { app } = require('electron')
  return path.join(app.getPath('documents'), 'Weave', 'rules')
}

function safeId(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
}

/** Validate a rule, returning a list of problems (empty means valid). */
function validate(rule) {
  const errors = []
  if (!rule || typeof rule !== 'object') return ['规则必须是对象']
  if (!safeId(rule.id)) errors.push('缺少合法 id')
  if (!/^https?:\/\//i.test(String(rule.url ?? ''))) errors.push('url 必须是 http(s)')

  const extract = rule.extract
  if (!extract || typeof extract !== 'object') {
    errors.push('缺少 extract')
  } else if (extract.kind === 'table') {
    // selector is optional: the runner picks the largest table.
  } else if (extract.kind === 'records') {
    if (!String(extract.root ?? '').trim()) errors.push('records 需要 root 选择器')
    if (!extract.fields || !Object.keys(extract.fields).length) errors.push('records 需要 fields')
  } else {
    errors.push('extract.kind 只能是 table 或 records')
  }

  const format = rule.output?.format ?? 'csv'
  if (!['csv', 'jsonl'].includes(format)) errors.push('output.format 只能是 csv 或 jsonl')
  if (extract && extract.kind === 'table' && format !== 'csv') {
    errors.push('表格抽取只支持 csv 输出')
  }
  return errors
}

function listRules() {
  try {
    const dir = rulesDir()
    if (!fs.existsSync(dir)) return []
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const id = name.replace(/\.json$/, '')
        try {
          const rule = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
          return { id, name: rule.name ?? id, url: rule.url, valid: validate({ ...rule, id }).length === 0 }
        } catch (error) {
          return { id, name: id, url: null, valid: false, error: error.message }
        }
      })
  } catch {
    return []
  }
}

function readRule(id) {
  const file = path.join(rulesDir(), `${safeId(id)}.json`)
  if (!fs.existsSync(file)) return null
  try {
    return { ...JSON.parse(fs.readFileSync(file, 'utf8')), id: safeId(id) }
  } catch {
    return null
  }
}

/** Write a rule. Returns the path so the caller can show where it landed. */
function saveRule(rule) {
  const id = safeId(rule?.id)
  const candidate = { ...rule, id }
  const errors = validate(candidate)
  if (errors.length) return { ok: false, errors }

  const dir = rulesDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${id}.json`)
  fs.writeFileSync(file, JSON.stringify(candidate, null, 2) + '\n', 'utf8')
  return { ok: true, path: file, rule: candidate }
}

/** Turn table rows into CSV, honouring the header row. */
function tableToCsv(headers, rows) {
  const escape = (value) => {
    const text = value == null ? '' : String(value)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const lines = []
  if (headers?.length) lines.push(headers.map(escape).join(','))
  for (const row of rows ?? []) lines.push(row.map(escape).join(','))
  return lines.join('\n') + '\n'
}

/**
 * Run a rule end to end: navigate, extract, serialise, save, audit.
 *
 * @param {string} id rule id
 * @param {{ paneId?: string, settleMs?: number }} options
 */
async function runRule(id, options = {}) {
  const rule = readRule(id)
  if (!rule) return { ok: false, error: `没有这个规则：${id}` }

  const errors = validate(rule)
  if (errors.length) return { ok: false, error: `规则不合法：${errors.join('；')}` }

  const panes = browserDriver.listPanes()
  const paneId = options.paneId ?? panes[0]
  if (!paneId) return { ok: false, error: '没有可用的网站窗格' }

  const startedAt = Date.now()

  const navigated = await browserDriver.navigate(paneId, rule.url)
  if (!navigated.ok) {
    audit.append({ action: 'capture.run', target: rule.url, outcome: 'failed', detail: navigated.error })
    return { ok: false, error: navigated.error ?? '导航失败' }
  }

  // Give the page a moment to settle; a rule cannot express "wait for X" yet.
  await new Promise((resolve) => setTimeout(resolve, Number(options.settleMs ?? 1500)))

  const extract = rule.extract
  let content
  let rowCount

  if (extract.kind === 'table') {
    const table = await browserDriver.table(paneId, extract.selector)
    if (!table.ok) {
      audit.append({ action: 'capture.run', target: rule.url, outcome: 'failed', detail: table.error })
      return { ok: false, error: table.error ?? '表格抽取失败' }
    }
    rowCount = table.rowCount ?? table.rows?.length ?? 0
    content = tableToCsv(table.headers, table.rows)
  } else {
    const records = await browserDriver.extract(paneId, {
      root: extract.root,
      fields: extract.fields,
      limit: extract.limit,
    })
    if (!records.ok) {
      audit.append({ action: 'capture.run', target: rule.url, outcome: 'failed', detail: records.error })
      return { ok: false, error: records.error ?? '记录抽取失败' }
    }
    rowCount = records.count ?? 0
    content =
      (rule.output?.format ?? 'csv') === 'jsonl' ? toJsonl(records.rows) : toCsv(records.rows)
  }

  const format = rule.output?.format ?? 'csv'
  const saved = await fsService.saveCapture({
    url: rule.url,
    name: rule.output?.name ?? rule.name ?? rule.id,
    format,
    content,
  })

  const result = {
    ok: saved.ok,
    ruleId: rule.id,
    url: rule.url,
    rowCount,
    format,
    path: saved.path,
    bytes: saved.bytes,
    durationMs: Date.now() - startedAt,
    error: saved.ok ? undefined : saved.error,
  }

  audit.append({
    action: 'capture.run',
    target: rule.url,
    outcome: saved.ok ? 'ok' : 'failed',
    detail: saved.ok ? `${rowCount} 行 -> ${format}` : saved.error,
    meta: { ruleId: rule.id, rowCount, path: saved.path },
  })

  return result
}

module.exports = { rulesDir, listRules, readRule, saveRule, runRule, validate, safeId }
