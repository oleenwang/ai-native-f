// 批量重命名的"计划层"：只算名字，不动磁盘。
//
// 拆出来不是为了分层好看。改名是唯一一个"执行顺序会改变正确性"的文件操作：
// A→B、B→C 如果按选择顺序执行，第二条会撞上第一条刚写下的 B，把 B 覆盖掉。
// 所以这里先算出一份单子（目标名、冲突、安全执行顺序），执行侧照单子干活；
// 也正因为不碰文件系统，verify-rename.mjs 能只用纯 Node 把规则全测一遍，
// 不需要拉起 Electron，也不需要准备一个真实目录。
//
// 大小写一律按 Windows 语义比较（大小写不敏感）：同一个目录里 A.txt 和 a.txt
// 不可能共存，所以它们是同一个名字。但"只改大小写"（a.txt → A.txt）是合法的
// 改名，不是冲突——这是 Windows 上最容易写错的一处，也是这里最需要测的一处。

const ILLEGAL_CHARS = /[<>:"/\\|?*\u0000-\u001f]/
const RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
const MAX_LENGTH = 255
const KNOWN_PLACEHOLDERS = new Set(['name', 'ext', 'index', 'date', 'parent'])
const CASE_MODES = new Set(['keep', 'lower', 'upper', 'title'])

/** Windows 比较文件名的方式：大小写不敏感。 */
function fold(name) {
  return String(name ?? '').toLowerCase()
}

/** 拆成主干与扩展名；扩展名带点，`a` 与 `.gitignore` 都没有扩展名。 */
function splitName(name) {
  const text = String(name ?? '')
  const dot = text.lastIndexOf('.')
  if (dot <= 0) return { stem: text, ext: '' }
  return { stem: text.slice(0, dot), ext: text.slice(dot) }
}

/**
 * 这个目标名在 Windows 上能不能用。返回 null 表示没问题，否则返回原因。
 * 前端拿它做逐行实时校验，所以文案要能直接给人看。
 */
function nameError(name) {
  const text = String(name ?? '')
  if (!text) return '目标文件名为空'
  if (text === '.' || text === '..') return '目标文件名不能是 . 或 ..'
  if (ILLEGAL_CHARS.test(text)) return '文件名不能包含 < > : " / \\ | ? * 或控制字符'
  if (/[. ]$/.test(text)) return '文件名不能以点或空格结尾'
  if (text.length > MAX_LENGTH) return `文件名超过 ${MAX_LENGTH} 个字符`
  const { stem } = splitName(text)
  if (RESERVED_NAMES.test(stem)) return `「${stem}」是 Windows 保留名`
  return null
}

/** 单行实时校验用的布尔版。 */
function isSafeName(name) {
  return nameError(name) === null
}

function formatIndex(value, pad) {
  const number = Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0
  const width = Number.parseInt(pad, 10)
  const sign = number < 0 ? '-' : ''
  const digits = String(Math.abs(number))
  if (!Number.isFinite(width) || width <= digits.length) return sign + digits
  return sign + digits.padStart(width, '0')
}

function formatDate(now) {
  const date = now instanceof Date ? now : new Date(now ?? Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

function applyCase(text, mode) {
  switch (mode) {
    case 'lower':
      return text.toLowerCase()
    case 'upper':
      return text.toUpperCase()
    case 'title':
      // 每个词的首字母大写；中文没有大小写，这里自然什么都不做。
      return text.replace(/(^|[\s\-_.])(\S)/g, (_, sep, ch) => sep + ch.toUpperCase())
    default:
      return text
  }
}

/**
 * 展开模板。记住是否用过 `{ext}`，外层据此决定要不要自动补扩展名。
 *
 * `{ext}` 自带点（`.jpg`）。如果模板里已经写了点，例如 `{name}.{ext}`，
 * 就不再补一个——两种写法都得到 `photo.jpg`，不会出现 `photo..jpg`。
 */
function expandPattern(pattern, ctx, report) {
  let out = ''
  let usedExt = false
  let last = 0
  const token = /\{([A-Za-z]+)(?::([^}]*))?\}/g
  let match

  while ((match = token.exec(pattern)) !== null) {
    out += pattern.slice(last, match.index)
    last = match.index + match[0].length
    const key = match[1].toLowerCase()

    if (!KNOWN_PLACEHOLDERS.has(key)) {
      // 未知占位符原样保留：悄悄吞掉比留下一个明显的花括号更危险。
      report({ kind: 'unknown-placeholder', token: match[0], message: `未知占位符 ${match[0]}，已原样保留` })
      out += match[0]
      continue
    }

    switch (key) {
      case 'name':
        out += ctx.name
        break
      case 'ext':
        usedExt = true
        out += ctx.ext && out.endsWith('.') ? ctx.ext.slice(1) : ctx.ext
        break
      case 'index':
        out += formatIndex(ctx.index, match[2])
        break
      case 'date':
        out += ctx.date
        break
      case 'parent':
        out += ctx.parent
        break
    }
  }

  out += pattern.slice(last)
  return { text: out, usedExt }
}

/**
 * 多步变换（查找替换 / 大小写 / 清理 / 插入 / 编号 叠加）。
 *
 * 编号用 `step.start + 选中位置`，而不是批次序号，因为用户看到的顺序就是
 * 勾选顺序；换选择顺序编号跟着换，这正是预览要能立刻反映出来的东西。
 */
function applySteps(stem, steps, ctx) {
  let out = stem
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue
    switch (step.kind) {
      case 'replace': {
        const find = String(step.find ?? '')
        if (!find) break
        out = out.split(find).join(String(step.replace ?? ''))
        break
      }
      case 'case':
        out = applyCase(out, step.mode)
        break
      case 'trim':
        out = out.trim().replace(/\s+/g, ' ')
        break
      case 'insert': {
        const text = String(step.text ?? '')
        out = step.at === 'start' ? text + out : out + text
        break
      }
      case 'number': {
        const start = Number.isFinite(Number(step.start)) ? Math.trunc(Number(step.start)) : 1
        const separator = step.separator == null ? '-' : String(step.separator)
        out = `${out}${separator}${formatIndex(start + ctx.position, step.pad)}`
        break
      }
    }
  }
  return out
}

/** 算出目标名（还没做最后清理与校验）。 */
function computeName(entry, ctx, options, report) {
  const { stem, ext } = splitName(entry.name)
  const keepExt = options.keepExtension ? ext : ''

  if (options.steps.length) {
    // 步骤里已经有「大小写」这一步，这里不再套 caseMode 免得叠两次。
    return applySteps(stem, options.steps, ctx) + keepExt
  }

  if (options.pattern) {
    const { text, usedExt } = expandPattern(
      options.pattern,
      { name: stem, ext, index: ctx.index, date: options.date, parent: ctx.parent },
      report,
    )
    if (usedExt) {
      // 模板自己写了扩展名：大小写只作用于主干，绝不悄悄改掉 .JPG。
      const parts = splitName(text)
      return applyCase(parts.stem, options.caseMode) + parts.ext
    }
    return applyCase(text, options.caseMode) + keepExt
  }

  let next = stem
  if (options.find) {
    if (options.isRegex) {
      const flags = options.regexFlags.includes('g') ? options.regexFlags : options.regexFlags + 'g'
      // 非法正则由调用方接住，逐项报 error，不让整个计划炸掉。
      next = next.replace(new RegExp(options.find, flags), options.replace)
    } else {
      next = next.split(options.find).join(options.replace)
    }
  }
  return applyCase(next, options.caseMode) + keepExt
}

function lastSegment(path) {
  const parts = String(path ?? '')
    .split(/[\\/]/)
    .filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

function parentOf(path) {
  const parts = String(path ?? '')
    .split(/[\\/]/)
    .filter(Boolean)
  return parts.length >= 2 ? parts[parts.length - 2] : ''
}

function normalizeEntry(file, defaultParent) {
  if (typeof file === 'string') {
    const text = file
    const looksLikePath = /[\\/]/.test(text)
    return {
      name: looksLikePath ? lastSegment(text) : text,
      path: text,
      parent: looksLikePath ? parentOf(text) : defaultParent,
    }
  }
  if (file && typeof file === 'object') {
    const path = typeof file.path === 'string' ? file.path : ''
    const name = typeof file.name === 'string' && file.name ? file.name : lastSegment(path)
    return { name, path: path || name, parent: parentOf(path) || defaultParent }
  }
  return { name: '', path: '', parent: defaultParent }
}

function normalizeOptions(options) {
  const source = options && typeof options === 'object' ? options : {}
  const indexStart = Number.isFinite(Number(source.indexStart)) ? Math.trunc(Number(source.indexStart)) : 1
  const indexStep = Number.isFinite(Number(source.indexStep)) ? Math.trunc(Number(source.indexStep)) : 1
  return {
    pattern: source.pattern == null ? '' : String(source.pattern),
    find: source.find == null ? '' : String(source.find),
    replace: source.replace == null ? '' : String(source.replace),
    isRegex: Boolean(source.isRegex),
    regexFlags: source.regexFlags == null ? 'g' : String(source.regexFlags),
    caseMode: CASE_MODES.has(source.caseMode) ? source.caseMode : 'keep',
    steps: Array.isArray(source.steps) ? source.steps : [],
    // 调用方自己算好了目标名（例如界面上逐行手动改过）时，用这套名字，
    // 但冲突检测和执行顺序照样走这一层——校验逻辑只该有一份。
    targets: Array.isArray(source.targets) ? source.targets.map((value) => (value == null ? '' : String(value))) : [],
    indexStart,
    indexStep,
    keepExtension: source.keepExtension !== false,
    date: formatDate(source.now),
    baseDir: typeof source.baseDir === 'string' ? source.baseDir : '',
  }
}

/**
 * 算出一份重命名计划。
 *
 * @param {Array<string|{name?:string,path?:string}>} files 选中项（顺序即编号顺序）
 * @param {object} options
 *   pattern / find / replace / isRegex / regexFlags / caseMode /
 *   indexStart / indexStep / keepExtension / steps / targets
 *   existing：目录里现有的名字（用来判断"目标已存在"）
 *   baseDir：只给名字不给路径时的上级目录（供 `{parent}`）
 *   now：注入"今天"，验收里用来把 `{date}` 钉死
 * @returns {{ok:boolean, plan:Array, conflicts:Array, warnings:Array, order:Array, summary:object}}
 */
function planRename(files, options = {}) {
  const opts = normalizeOptions(options)
  const list = Array.isArray(files) ? files : []
  const defaultParent = lastSegment(opts.baseDir)

  const warnings = []
  const reported = new Set()
  const report = (warning) => {
    const key = warning.token ?? warning.message
    if (reported.has(key)) return
    reported.add(key)
    warnings.push(warning)
  }

  // `existing` 是"目录里已有哪些名字"，含本批次自己。大小写折叠后比较。
  const existing = new Set()
  for (const item of Array.isArray(options.existing) ? options.existing : []) {
    const raw = typeof item === 'string' ? item : item?.name || item?.path || ''
    const name = lastSegment(raw)
    if (name) existing.add(fold(name))
  }

  // 1) 逐项算目标名 + 基础校验。
  const seenSources = new Set()
  const plan = list.map((file, position) => {
    const entry = normalizeEntry(file, defaultParent)
    const index = opts.indexStart + position * opts.indexStep
    const ctx = { index, position, parent: entry.parent || defaultParent }

    let to = ''
    let error = null
    const explicit = opts.targets.length ? opts.targets[position] : null
    try {
      // Windows 不允许名字以点或空格结尾，直接去掉；去掉后空名会在校验里报错。
      const raw = explicit === null ? computeName(entry, ctx, opts, report) : explicit
      to = String(raw).replace(/[. ]+$/, '')
      error = nameError(to)
    } catch (thrown) {
      error = thrown && thrown.message ? thrown.message : String(thrown)
    }

    if (!error && seenSources.has(fold(entry.name))) {
      error = `同一批次里重复出现了 ${entry.name}`
    }
    seenSources.add(fold(entry.name))

    return {
      from: entry.name,
      to,
      path: entry.path || entry.name,
      error,
      conflict: false,
      changed: !error && to !== entry.name,
      index,
      position,
      parent: ctx.parent,
    }
  })

  const conflicts = []
  const effective = plan.filter((item) => !item.error && item.changed)

  // 2) 两个源映射到同一个目标。
  const byTarget = new Map()
  for (const item of effective) {
    const key = fold(item.to)
    const bucket = byTarget.get(key)
    if (bucket) bucket.push(item)
    else byTarget.set(key, [item])
  }
  for (const bucket of byTarget.values()) {
    if (bucket.length < 2) continue
    for (const item of bucket) item.conflict = true
    const names = bucket.map((item) => item.from)
    conflicts.push({
      kind: 'duplicate',
      to: bucket[0].to,
      froms: names,
      message: `${names.join('、')} 会得到同一个名字 ${bucket[0].to}`,
    })
  }

  // 3) 目标已被占用。
  //
  // "腾名字"只算真会离开原名的那批：a.txt → A.txt 改完仍占着 a 这个名字，
  // 不能把它当成"空出来的坑"让给别的文件。
  const vacating = new Set()
  for (const item of effective) {
    if (fold(item.from) !== fold(item.to)) vacating.add(fold(item.from))
  }

  for (const item of effective) {
    if (item.conflict) continue
    // 只改大小写：占着这个名字的就是它自己。
    if (fold(item.to) === fold(item.from)) continue
    if (!existing.has(fold(item.to))) continue
    if (vacating.has(fold(item.to))) continue
    item.conflict = true
    conflicts.push({
      kind: 'exists',
      to: item.to,
      froms: [item.from],
      message: `${item.to} 已经存在，且占用它的文件不会腾出这个名字`,
    })
  }

  // 4) 拓扑排序：谁的名字被别人的目标占着，就得等别人先改名。
  const blockers = new Map() // 源名（折叠）→ 会离开该名字的计划项
  for (const item of effective) {
    if (fold(item.from) !== fold(item.to)) blockers.set(fold(item.from), item)
  }

  const deps = new Map()
  const dependents = new Map()
  for (const item of effective) deps.set(item, new Set())
  for (const item of effective) {
    const blocker = blockers.get(fold(item.to))
    if (!blocker || blocker === item) continue
    if (deps.get(item).has(blocker)) continue
    deps.get(item).add(blocker)
    if (!dependents.has(blocker)) dependents.set(blocker, [])
    dependents.get(blocker).push(item)
  }

  const ready = effective.filter((item) => deps.get(item).size === 0)
  const ordered = []
  while (ready.length) {
    ready.sort((a, b) => a.position - b.position)
    const item = ready.shift()
    ordered.push(item)
    for (const next of dependents.get(item) ?? []) {
      const pending = deps.get(next)
      pending.delete(item)
      if (pending.size === 0) ready.push(next)
    }
  }

  const stuck = effective.filter((item) => !ordered.includes(item))
  if (stuck.length) {
    // A→B 与 B→A：两条都得先让对方腾地方。真做要引入临时名（A→tmp→B→A），
    // 那是三步改名加一条回滚路径，代价远大于让用户分两次点。
    warnings.push({
      kind: 'cycle',
      froms: stuck.map((item) => item.from),
      message: `这些名字互相占位，无法只靠改名完成（${stuck
        .map((item) => `${item.from}→${item.to}`)
        .join('、')}）；请分两次改名`,
    })
  }

  const ok = !conflicts.length && !stuck.length && plan.every((item) => !item.error)

  return {
    ok,
    plan,
    conflicts,
    warnings,
    // 安全执行顺序：只含需要真正执行、且排得出顺序的项。
    // 调用方必须先用 ok 决定能不能执行——有冲突时这里仍会给出条目顺序，
    // 那只是"如果非撞不可会怎么排"，不代表该执行。
    order: ordered.map((item) => ({
      from: item.from,
      to: item.to,
      path: item.path,
      index: item.index,
    })),
    summary: {
      total: plan.length,
      changed: effective.length,
      errors: plan.filter((item) => item.error).length,
      conflicts: conflicts.length,
    },
  }
}

const api = { planRename, isSafeName, nameError, splitName, formatIndex, formatDate, MAX_LENGTH }

// 同一份实现要给三处用：Electron 主进程 require 它、纯 Node 的 verify 脚本
// require 它、渲染进程 import 它。Vite 只对 node_modules 里的 CJS 做转换，
// 所以渲染侧走 globalThis：`import '.../rename-plan.cjs'` 只求它执行一遍。
if (typeof module !== 'undefined' && module.exports) module.exports = api
if (typeof globalThis !== 'undefined') globalThis.WeaveRenamePlan = api
