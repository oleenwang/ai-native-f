// 云文档适配器：把网页文档（飞书 / Google Docs / 腾讯文档 / 任意站点）抽成知识库记录。
//
// 为什么是"规则包 + 适配器"，而不是给每个站点写一段代码：网页会改版，改版时应该改
// 一个可读、可 diff 的 JSON，而不是重新发版。规则包和内建的 examples/adapters 一样
// 都是文件，用户目录里的同名 id 可以覆盖内置——这样"AI 改规则"和"用户看规则"发生在
// 同一个对象上。
//
// 这一层只做四件事，每件都有明确的边界：
//   1. 选窗格：只驱动用户面前真实存在的网页窗格（browserDriver），不偷偷开第二个
//      浏览器。没有窗格就明确报错，而不是假装成功。
//   2. 抽正文：按适配器的 extract 抽取；没有适配器命中时用 generic-article 的
//      article 抽取（标题 + 段落块）。抽不到就返回空并说明，绝不编造内容。
//   3. 切块：按段落累积到 1200 字符，尽量不切断句子。块是知识库的检索单位，
//      切得粗会把整章塞进一个向量，切得细会把一句话拆成两半，两者都难用。
//   4. 落库：写 `doc.ingested` 事件。事件日志是唯一权威，投影只是它的 fold；
//      folder-core / events-log 的哈希链、批量写、tombstone 全部原样复用，本层
//      不重新发明存储。
//
// 幂等不靠 url，靠内容哈希：同一个 url 的正文没变就不写新事件（返回
// unchanged:true），正文变了就写新版本。用 url 判重会把"页面改了一句话"和"同一页
// 重复摄入"混为一谈——前者恰恰是知识库最需要看见的变化。
//
// 人机验证（Cloudflare / Turnstile / reCAPTCHA / 登录墙）只做检测，绝不尝试绕过：
// 这是产品诚实性的底线。检测到就返回 needs-human，把窗格留给用户，用户完成后同一
// 窗格即可继续——clearance cookie 落在同一个持久会话里，不依赖任何指纹伪装。
//
// 依赖边界：本文件顶层只 require 纯 Node 模块（fs-service / events-log /
// folder-core），browser-driver 在函数里懒加载。这样 tools/verify-cloud-adapter.mjs
// 既能脱离桌面壳单测切块与规则匹配，又能在应用进程内驱动真实网页窗格。

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const fsService = require('./fs-service.cjs')
const eventsLog = require('./events-log.cjs')
const folderCore = require('./folder-core.cjs')

/** 内置规则包目录：随应用发布，和 examples/plugins 是同一个"文件即能力"的思路。 */
const BUILTIN_DIR = path.join(__dirname, '..', 'examples', 'adapters')

/** 摄入事件类型。知识库消费方按这个类型过滤，不猜 payload 结构。 */
const DOC_EVENT = 'doc.ingested'

/** 单块上限（字符）。1200 ≈ 中文 600 字，落在一个合理的检索粒度上。 */
const CHUNK_LIMIT = 1200
/** 单次摄入最多写多少块：防止一个超长页面把一条事件撑成几十 MB。 */
const MAX_CHUNKS = 2000
/** 导航后等待渲染的默认毫秒数。规则包可以按站点覆盖。 */
const DEFAULT_SETTLE_MS = 1500
const MAX_SETTLE_MS = 30_000

/** match 的 `*` 通配符缓存：同一批 URL 会被反复匹配，每次重建 RegExp 没必要。 */
const patternCache = new Map()

/* ---------------------------------------------------------------------------
 * 规则包：读取、校验、匹配
 * ------------------------------------------------------------------------- */

/**
 * 用户规则包目录。
 *
 * 默认是 <Documents>/Weave/adapters，与 <Documents>/Weave/rules、/data、/audit 放在
 * 一起：用户只需要记住 Weave 在 Documents 下有一个目录。WEAVE_ADAPTERS_DIR 是测试
 * 与开发用的覆盖入口（和 main.cjs 的 WEAVE_USERDATA 同一性质），让验收脚本能把
 * "用户覆盖内置"跑在临时目录里，而不是往用户的真实 Documents 里写文件。
 */
function userAdaptersDir() {
  const override = String(process.env.WEAVE_ADAPTERS_DIR ?? '').trim()
  if (override) return path.resolve(override)
  try {
    const { app } = require('electron')
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('documents'), 'Weave', 'adapters')
    }
  } catch {
    /* 纯 Node 环境（单测）：退回 home 下的默认位置 */
  }
  return path.join(require('node:os').homedir(), 'Documents', 'Weave', 'adapters')
}

function builtinAdaptersDir() {
  return BUILTIN_DIR
}

/** 通配符 → 正则：只认 `*`（任意长度、可空），不引入 glob 依赖。 */
function wildcardRegExp(pattern) {
  const text = String(pattern ?? '')
  const cached = patternCache.get(text)
  if (cached) return cached
  const escaped = text
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  const regExp = new RegExp(`^${escaped}$`, 'i')
  patternCache.set(text, regExp)
  return regExp
}

function wildcardMatch(pattern, url) {
  try {
    return wildcardRegExp(pattern).test(String(url ?? ''))
  } catch {
    return false
  }
}

/**
 * 匹配的具体度：字面字符越多越具体。
 *
 * 不用"规则包顺序"决定优先级：文件名的排序（generic-article 恰好在前）会让兜底
 * 规则抢走本应命中专用规则包的 URL。具体度 + 用户优先，才是文件顺序无关的。
 */
function patternSpecificity(pattern) {
  return String(pattern ?? '').replace(/\*/g, '').length
}

const EXTRACT_KINDS = new Set(['article', 'records', 'table'])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampSettleMs(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(MAX_SETTLE_MS, Math.max(0, Math.trunc(number)))
}

/**
 * 校验并归一化一个规则包。
 *
 * 校验刻意严格、报错刻意具体：规则包是用户/AI 可以手改的文件，校验失败时最重要
 * 的信息是"哪一条不合法"，而不是一句"规则不合法"。
 */
function validateAdapter(raw) {
  const errors = []
  if (!isPlainObject(raw)) return { ok: false, errors: ['规则包必须是 JSON 对象'] }

  const id = String(raw.id ?? '').trim()
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
    errors.push('id 必须是 1-64 位字母/数字/点/下划线/短横线')
  }
  const name = String(raw.name ?? '').trim()
  if (!name) errors.push('缺少 name')

  const match = Array.isArray(raw.match) ? raw.match : []
  if (!match.length) errors.push('match 必须是非空数组（例如 ["https://docs.google.com/document/*"]）')
  else if (match.some((pattern) => typeof pattern !== 'string' || !pattern.trim())) {
    errors.push('match 的每一项都必须是非空字符串')
  }

  const extract = isPlainObject(raw.extract) ? raw.extract : null
  if (!extract) {
    errors.push('缺少 extract')
  } else if (!EXTRACT_KINDS.has(String(extract.kind ?? ''))) {
    errors.push('extract.kind 只能是 article / records / table')
  } else if (extract.kind === 'records') {
    if (!String(extract.root ?? '').trim()) errors.push('records 需要 root 选择器')
    if (!isPlainObject(extract.fields) || !Object.keys(extract.fields).length) {
      errors.push('records 需要 fields')
    }
  }

  let revision = null
  if (raw.revision !== undefined && raw.revision !== null) {
    if (!isPlainObject(raw.revision)) errors.push('revision 必须是对象')
    else if (raw.revision.selector !== undefined && typeof raw.revision.selector !== 'string') {
      errors.push('revision.selector 必须是字符串')
    } else {
      revision = {
        ...(raw.revision.selector ? { selector: raw.revision.selector } : {}),
        ...(raw.revision.attr ? { attr: String(raw.revision.attr) } : {}),
      }
    }
  }

  if (errors.length) return { ok: false, errors }

  return {
    ok: true,
    adapter: {
      id,
      name,
      match: match.map((pattern) => String(pattern)),
      settleMs: clampSettleMs(raw.settleMs, DEFAULT_SETTLE_MS),
      extract: { ...extract },
      ...(revision ? { revision } : {}),
      ...(typeof raw.notes === 'string' && raw.notes.trim() ? { notes: raw.notes.trim() } : {}),
    },
  }
}

/** 列出一个目录里的 .json 规则包文件；路径先过 fs-service 的 allowlist。 */
function adapterFiles(dir, source) {
  const safe = fsService.resolveSafe(dir)
  if (!safe.ok) return { source, dir, files: [], error: safe.reason }
  if (!fs.existsSync(safe.path)) return { source, dir: safe.path, files: [] }

  let names
  try {
    names = fs.readdirSync(safe.path)
  } catch (error) {
    return { source, dir: safe.path, files: [], error: error.message }
  }

  names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const files = []
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json')) continue
    const file = path.join(safe.path, name)
    const safeFile = fsService.resolveSafe(file)
    if (!safeFile.ok) {
      files.push({ path: file, name, error: safeFile.reason })
      continue
    }
    files.push({ path: safeFile.path, name })
  }
  return { source, dir: safe.path, files }
}

/**
 * 扫描内置 + 用户规则包。
 *
 * 合并规则：同 id 时用户覆盖内置（并记进 overrides，方便 UI/验收说清"这条是谁的"）。
 * 扫描是纯读，随时可调用：规则文件改了不用重启，下一次摄入就生效。
 *
 * @returns {{ adapters: Array<object>, dirs: { builtin: string, user: string }, errors: Array<object>, overrides: Array<object> }}
 */
function listAdapters() {
  const dirs = { builtin: builtinAdaptersDir(), user: userAdaptersDir() }
  const errors = []
  const overrides = []
  const byId = new Map()

  for (const [source, dir] of [
    ['builtin', dirs.builtin],
    ['user', dirs.user],
  ]) {
    const listing = adapterFiles(dir, source)
    if (listing.error) {
      errors.push({ source, dir: listing.dir, error: listing.error })
      continue
    }
    for (const file of listing.files) {
      if (file.error) {
        errors.push({ source, path: file.path, error: file.error })
        continue
      }
      let parsed
      try {
        parsed = JSON.parse(fs.readFileSync(file.path, 'utf8'))
      } catch (error) {
        errors.push({ source, path: file.path, error: `不是合法 JSON：${error.message}` })
        continue
      }
      const checked = validateAdapter(parsed)
      if (!checked.ok) {
        errors.push({ source, path: file.path, error: checked.errors.join('；') })
        continue
      }
      const adapter = {
        ...checked.adapter,
        source,
        path: file.path,
        file: file.name,
      }
      const existing = byId.get(adapter.id)
      if (existing) {
        if (source === 'user') {
          overrides.push({ id: adapter.id, from: existing.source, to: 'user', path: adapter.path })
        } else {
          errors.push({
            source,
            path: adapter.path,
            error: `内置规则包 id 重复：${adapter.id}（已有 ${existing.path}）`,
          })
          continue
        }
      }
      byId.set(adapter.id, adapter)
    }
  }

  const adapters = [...byId.values()].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  )
  return { adapters, dirs, errors, overrides }
}

/** 按 id 取适配器（先看用户目录，listAdapters 已经把覆盖算好了）。 */
function getAdapter(id, adapters) {
  const wanted = String(id ?? '').trim()
  if (!wanted) return null
  const list = Array.isArray(adapters) ? adapters : listAdapters().adapters
  return list.find((adapter) => adapter.id === wanted) ?? null
}

/**
 * 按 URL 选适配器：命中的规则包里取"最具体"的那一个。
 *
 * `*` 具体度为 0，所以 generic-article 永远排在最后，只在没有专用规则时兜底；
 * 同具体度时用户规则赢——用户手写的一条覆盖同类内置规则是合理预期。
 */
function findAdapter(url, adapters) {
  const target = String(url ?? '').trim()
  if (!target) return null
  const list = Array.isArray(adapters) ? adapters : listAdapters().adapters

  let best = null
  for (const adapter of list) {
    let specificity = -1
    for (const pattern of adapter.match ?? []) {
      if (!wildcardMatch(pattern, target)) continue
      specificity = Math.max(specificity, patternSpecificity(pattern))
    }
    if (specificity < 0) continue
    const rank = adapter.source === 'user' ? 1 : 0
    if (
      !best ||
      specificity > best.specificity ||
      (specificity === best.specificity && rank > best.rank)
    ) {
      best = { adapter, specificity, rank }
    }
  }
  return best ? best.adapter : null
}

/** 兜底适配器：即使 examples/adapters 里的 generic-article.json 被删，摄入也不静默失败。 */
const FALLBACK_ADAPTER = Object.freeze({
  id: 'generic-article',
  name: '通用网页正文',
  match: ['*'],
  settleMs: DEFAULT_SETTLE_MS,
  extract: { kind: 'article' },
  source: 'fallback',
})

/* ---------------------------------------------------------------------------
 * 抽取脚本：在网页里跑，只返回 JSON
 * ------------------------------------------------------------------------- */

/**
 * 正文抽取脚本。
 *
 * 为什么不直接用 page-snapshot 的 text：那份快照的用途是给模型看"页面上有什么"，
 * 它把空白压成单个空格，段落边界因此消失——而切块恰恰要按段落切。所以这里单独
 * 收集块级元素，保留段落。
 *
 * 嵌套选择器（<li><p>…</p></li>）用克隆剔除后代的方式取"本元素自己的文字"：如果
 * 直接取 innerText 会把子节点文字重复一遍，直接跳过父节点又会丢掉 <li> 自己的文字。
 */
function articleScript(spec) {
  const payload = JSON.stringify(spec ?? {})
  return `
(() => {
  const spec = ${payload};
  const MAX_BLOCKS = 2000;
  const MAX_CHARS = 400000;
  const blockSelector = spec.blockSelector || 'h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,figcaption,dd,dt,tr';
  const rootSel = spec.contentSelector || 'body';
  const root = (rootSel && rootSel !== 'body') ? (document.querySelector(rootSel) || document.body) : document.body;
  if (!root) return { ok: false, error: '页面没有 body' };

  const clean = (value) =>
    String(value == null ? '' : value)
      .replace(/\\u00a0/g, ' ')
      .replace(/[ \\t]+/g, ' ')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();

  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    if (Number(style.opacity) === 0) return false;
    return true;
  };

  const levelOf = (tag) => {
    if (tag === 'h1') return 1;
    if (tag === 'h2') return 2;
    if (tag === 'h3') return 3;
    if (tag === 'h4') return 4;
    if (tag === 'h5') return 5;
    if (tag === 'h6') return 6;
    return 0;
  };

  const blocks = [];
  let chars = 0;
  let truncated = false;

  for (const el of root.querySelectorAll(blockSelector)) {
    if (blocks.length >= MAX_BLOCKS || chars >= MAX_CHARS) { truncated = true; break; }
    if (!isVisible(el)) continue;

    const tag = el.tagName.toLowerCase();
    const level = levelOf(tag);
    const nested = el.querySelectorAll(blockSelector);
    let text;
    if (nested.length) {
      const clone = el.cloneNode(true);
      for (const child of clone.querySelectorAll(blockSelector)) child.remove();
      text = clean(clone.innerText || clone.textContent || '');
    } else {
      text = clean(el.innerText || el.textContent || '');
    }
    if (!text) continue;

    if (level) blocks.push({ kind: 'heading', level, text });
    else blocks.push({ kind: 'paragraph', text });
    chars += text.length;
    if (chars >= MAX_CHARS) truncated = true;
  }

  const h1 = document.querySelector('h1');
  const title = clean(document.title || '') || (h1 ? clean(h1.innerText || '') : '');
  return { ok: true, url: location.href, title, blocks, chars, truncated };
})()
`
}

/** 读 revision（可选）：页面上的版本号/时间戳，写进事件供人判断"这份是第几版"。 */
async function readRevision(paneId, revision) {
  if (!revision || !revision.selector) return null
  const expression = `
    (() => {
      const el = document.querySelector(${JSON.stringify(revision.selector)});
      if (!el) return '';
      const attr = ${JSON.stringify(revision.attr ?? null)};
      const value = attr && attr !== 'text' ? (el.getAttribute(attr) || '') : (el.innerText || el.textContent || '');
      return String(value).replace(/\\s+/g, ' ').trim();
    })()
  `
  const result = await require('./browser-driver.cjs').evaluate(paneId, expression)
  if (!result.ok) return null
  const value = String(result.value ?? '').trim()
  return value || null
}

/**
 * 按适配器抽取，统一返回 { ok, title, blocks, truncated, rowCount? }。
 *
 * 三种 kind 最终都落到"块"上：切块、幂等、事件格式因此只有一套实现，新增抽取
 * 方式只是多一个把内容变成块的函数。
 */
async function extractByAdapter(paneId, adapter, pageTitle) {
  const browserDriver = require('./browser-driver.cjs')
  const extract = adapter.extract ?? {}
  const kind = extract.kind ?? 'article'

  if (kind === 'records') {
    const result = await browserDriver.extract(paneId, {
      root: extract.root,
      fields: extract.fields,
      limit: extract.limit,
    })
    if (!result.ok) return { ok: false, error: result.error ?? '记录抽取失败' }
    const rows = Array.isArray(result.rows) ? result.rows : []
    const blocks = rows
      .map((row) =>
        Object.entries(row ?? {})
          .map(([key, value]) => `${key}: ${value == null ? '' : String(value)}`)
          .join('；'),
      )
      .filter(Boolean)
      .map((text) => ({ kind: 'paragraph', text }))
    return { ok: true, title: pageTitle, blocks, rowCount: rows.length, truncated: false }
  }

  if (kind === 'table') {
    const result = await browserDriver.table(paneId, extract.selector)
    if (!result.ok) return { ok: false, error: result.error ?? '表格抽取失败' }
    const lines = []
    if (Array.isArray(result.headers) && result.headers.length) {
      lines.push(result.headers.join(' | '))
    }
    for (const row of result.rows ?? []) {
      lines.push(Array.isArray(row) ? row.join(' | ') : String(row))
    }
    const blocks = lines
      .map((line) => String(line).trim())
      .filter(Boolean)
      .map((text) => ({ kind: 'paragraph', text }))
    return {
      ok: true,
      title: pageTitle,
      blocks,
      rowCount: result.rowCount ?? (result.rows?.length ?? 0),
      truncated: false,
    }
  }

  const result = await browserDriver.evaluate(
    paneId,
    articleScript({
      contentSelector: extract.contentSelector,
      blockSelector: extract.blockSelector,
    }),
  )
  if (!result.ok) return { ok: false, error: result.error ?? '正文抽取失败' }
  const value = result.value ?? {}
  if (value.ok === false) return { ok: false, error: value.error ?? '正文抽取失败' }
  const title = String(value.title ?? '').trim() || pageTitle || ''
  return {
    ok: true,
    title,
    blocks: Array.isArray(value.blocks) ? value.blocks : [],
    truncated: Boolean(value.truncated),
  }
}

/* ---------------------------------------------------------------------------
 * 切块：按段落累积到 1200 字符，尽量不切断句子
 * ------------------------------------------------------------------------- */

/** 句子切分。优先用 Intl.Segmenter（中英文都按真实句界切），没有就退回标点正则。 */
function splitSentences(text) {
  const value = String(text ?? '')
  if (!value) return []
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' })
      const pieces = [...segmenter.segment(value)]
        .map((part) => part.segment.trim())
        .filter(Boolean)
      if (pieces.length) return pieces
    }
  } catch {
    /* 老运行时不支持 Segmenter：下面的正则兜底 */
  }
  return (
    value
      .match(/[^。！？!?\n]+[。！？!?]*|\n+/g)
      ?.map((piece) => piece.trim())
      .filter(Boolean) ?? [value]
  )
}

/**
 * 把块切成 chunk。
 *
 * 规则：
 *   - 标题块开启一个章节：当前 buffer 先落块，之后的块带上 heading 元数据；
 *   - 段落按 \n\n 拼进当前 buffer，超过 1200 就落块、从新段开始；
 *   - 单段本身就超过 1200 时按句子切，句子仍超长才硬切（这是唯一会切断句子的情况，
 *     不能假装能避免：切块上限是硬约束，长句子只能截断）。
 *
 * 返回的 chunk 形如 { index, heading?, text }。heading 不重复进 text：它既是检索
 * 时可用的章节名，也避免把标题在每块里重复一遍。
 *
 * @returns {{ chunks: Array<{index:number, heading?:string, text:string}>, truncated: boolean }}
 */
function chunkArticle(blocks) {
  const chunks = []
  let heading = null
  let buffer = ''

  const flush = () => {
    const text = buffer.trim()
    if (text) {
      chunks.push({ index: chunks.length, ...(heading ? { heading } : {}), text })
    }
    buffer = ''
  }

  const append = (piece) => {
    if (!piece) return
    if (!buffer) {
      buffer = piece
      return
    }
    if (buffer.length + 2 + piece.length <= CHUNK_LIMIT) {
      buffer += '\n\n' + piece
      return
    }
    flush()
    buffer = piece
  }

  const appendBlock = (text) => {
    if (text.length <= CHUNK_LIMIT) {
      append(text)
      return
    }
    for (const sentence of splitSentences(text)) {
      if (sentence.length <= CHUNK_LIMIT) {
        append(sentence)
        continue
      }
      for (let start = 0; start < sentence.length; start += CHUNK_LIMIT) {
        append(sentence.slice(start, start + CHUNK_LIMIT))
      }
    }
  }

  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block.text !== 'string') continue
    const text = block.text.trim()
    if (!text) continue
    if (block.kind === 'heading') {
      flush()
      heading = text
      continue
    }
    appendBlock(text)
  }
  flush()

  if (chunks.length > MAX_CHUNKS) {
    return { chunks: chunks.slice(0, MAX_CHUNKS), truncated: true }
  }
  return { chunks, truncated: false }
}

/**
 * 内容哈希：把 chunk 拼接后求 sha256。
 *
 * 拼接时把 heading 也算进去：两份正文相同、章节标题不同的文档确实是两个版本，
 * 只用正文哈希会把这种变化吞掉。这是幂等的唯一依据——url 不参与。
 */
function contentHashOf(chunks) {
  const canonical = (Array.isArray(chunks) ? chunks : [])
    .map((chunk) => (chunk.heading ? `${chunk.heading}\n` : '') + String(chunk.text ?? ''))
    .join('\n\n')
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/* ---------------------------------------------------------------------------
 * 事件读写
 * ------------------------------------------------------------------------- */

/** 文件夹路径校验：所有落盘路径都走 fs-service 的 allowlist，与界面/MCP 同一边界。 */
function resolveFolder(folder) {
  const raw = String(folder ?? '').trim()
  if (!raw) throw new Error('文件夹路径不能为空')
  const safe = fsService.resolveSafe(raw)
  if (!safe.ok) throw new Error(safe.reason ?? '路径不在允许浏览的根目录内')
  if (!fs.existsSync(safe.path)) throw new Error(`文件夹不存在：${safe.path}`)
  if (!fs.statSync(safe.path).isDirectory()) throw new Error(`不是目录：${safe.path}`)
  return safe.path
}

function schemaFileOf(root) {
  return path.join(root, eventsLog.FOLDER_DIR, 'schema_version')
}

/** 读全部 doc.ingested 事件。链断裂时 eventsLog.read 会抛错——不吞掉坏日志。 */
function readDocEvents(root) {
  return eventsLog.read(root).filter((event) => event.type === DOC_EVENT)
}

/** 同一 URL 最近一次成功摄入的事件；版本号与内容哈希都以它为基准。 */
function latestIngest(root, url) {
  const target = String(url ?? '')
  let latest = null
  for (const event of readDocEvents(root)) {
    const payload = event.payload ?? {}
    if (String(payload.url ?? '') !== target) continue
    if (!latest || Number(event.seq) > Number(latest.seq)) latest = event
  }
  return latest
}

/**
 * 列出已摄入的云文档：按 url 折叠，每个 url 只留最近一次事件。
 *
 * 读的是事件日志（权威），不是另写一份索引文件：多一份索引就多一处可能和日志
 * 对不上的状态。
 */
function listDocs(folder) {
  const root = resolveFolder(folder)
  if (!fs.existsSync(schemaFileOf(root))) {
    return {
      initialized: false,
      count: 0,
      headSeq: 0,
      docs: [],
      message: `文件夹 ${root} 还没有知识库（缺少 .folder/schema_version）。调用 weave_folder_init 建库，或直接摄入一次。`,
    }
  }

  const events = eventsLog.read(root)
  const byUrl = new Map()
  for (const event of events) {
    if (event.type !== DOC_EVENT) continue
    const payload = event.payload ?? {}
    const url = String(payload.url ?? '')
    if (!url) continue
    const previous = byUrl.get(url)
    if (previous && Number(event.seq) <= previous.seq) continue
    byUrl.set(url, {
      url,
      title: String(payload.title ?? ''),
      adapterId: String(payload.adapterId ?? ''),
      chunkCount: Array.isArray(payload.chunks) ? payload.chunks.length : Number(payload.chunkCount) || 0,
      version: Number(payload.version) || 1,
      contentHash: payload.contentHash ?? null,
      lastIngestedAt: event.at,
      seq: Number(event.seq),
    })
  }

  const docs = [...byUrl.values()].sort((left, right) => right.seq - left.seq)
  return {
    initialized: true,
    count: docs.length,
    headSeq: events.length ? Number(events[events.length - 1].seq) : 0,
    docs,
  }
}

/** 审计是旁路：写失败不能把一次已经成功的摄入判成失败。 */
function audit(record) {
  try {
    require('./audit-log.cjs').append(record)
  } catch {
    /* best-effort */
  }
}

function delay(ms) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* ---------------------------------------------------------------------------
 * 摄入
 * ------------------------------------------------------------------------- */

/**
 * 摄入一个网页文档到文件夹自带的知识库。
 *
 * 步骤：选窗格 → 导航 → 等 settle → 挑战检测 → 抽取 → 切块 → 内容哈希判重 →
 * 写 doc.ingested 事件。
 *
 * 失败语义分三类，调用方可以据此决定要不要打扰用户：
 *   - { ok:false, needsHuman:true }：人机验证 / 登录墙阻挡，等用户在同一窗格完成；
 *   - { ok:false, reason:'empty-extract' }：抽不到正文（例如 Google Docs 的 canvas），
 *     如实说明，不写空事件；
 *   - { ok:false, error }：窗格缺失、导航失败、路径不合法等真正的错误。
 *
 * @param {string} folder 知识库文件夹绝对路径（必须在 fs-service 允许的根目录内）
 * @param {string} url 网页文档地址（http/https）
 * @param {{ adapterId?: string, settleMs?: number, paneId?: string }} [options]
 */
async function ingestUrl(folder, url, options = {}) {
  const root = resolveFolder(folder)
  const targetUrl = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(targetUrl)) {
    return { ok: false, error: '需要 http(s) 地址', url: targetUrl }
  }

  // 1. 选一个可用的网页窗格。没有就明确报错：浏览能力长在用户眼前的窗格上，
  //    这里不另起一个隐藏浏览器，否则"AI 看到的"和"用户看到的"会分叉。
  const panes = require('./browser-driver.cjs').listPanes()
  const requestedPane = options.paneId ? String(options.paneId) : null
  const paneId = requestedPane ?? (panes.length ? panes[0] : null)
  if (!paneId) {
    return {
      ok: false,
      error:
        '没有可用的网页窗格：请先在 Weave 里打开一个网页窗格（或调用 weave_run_action 执行 web.open），再摄入。',
      url: targetUrl,
    }
  }
  if (requestedPane && !panes.includes(requestedPane)) {
    return {
      ok: false,
      error: `指定的窗格不可驱动：${requestedPane}（当前可用：${panes.join(', ') || '无'}）`,
      url: targetUrl,
    }
  }

  // 适配器：显式指定优先，否则按 URL 匹配，最后用兜底规则。匹配用"请求的 URL"，
  // 因为重定向后的地址可能已经是登录页/中间页，反而匹配不到站点规则。
  const registry = listAdapters()
  let adapter
  if (options.adapterId) {
    adapter = getAdapter(options.adapterId, registry.adapters)
    if (!adapter) {
      return {
        ok: false,
        error: `没有这个适配器：${options.adapterId}（可用：${
          registry.adapters.map((item) => item.id).join(', ') || '无'
        }）`,
        url: targetUrl,
      }
    }
  } else {
    adapter = findAdapter(targetUrl, registry.adapters) ?? FALLBACK_ADAPTER
  }

  // 2. 导航。窗口策略（scheme / allow-deny / 速率）在 browser-driver 里统一执行。
  const navigated = await require('./browser-driver.cjs').navigate(paneId, targetUrl)
  if (!navigated.ok) {
    audit({ action: 'doc.ingest', target: targetUrl, outcome: 'failed', detail: navigated.error })
    return { ok: false, error: navigated.error ?? '导航失败', adapterId: adapter.id, url: targetUrl }
  }

  const settleMs = clampSettleMs(options.settleMs ?? adapter.settleMs, DEFAULT_SETTLE_MS)
  await delay(settleMs)

  // 网页可能已经跳转（登录、重定向）：以窗格里的真实 URL/标题为准。
  const state = require('./browser-driver.cjs').state(paneId)
  const pageUrl = state.ok && state.url ? state.url : navigated.url ?? targetUrl
  const pageTitle = state.ok ? String(state.title ?? '') : ''

  // 3. 挑战检测。检测到就交还给人：不绕过、不伪造、不把验证页当正文。
  const challenge = await require('./browser-driver.cjs').challenge(paneId)
  if (!challenge.ok) {
    return { ok: false, error: challenge.error ?? '无法检测页面状态', adapterId: adapter.id, url: pageUrl }
  }
  if (challenge.challenge || challenge.hasPasswordField) {
    const reason = challenge.challenge ? 'challenge' : 'login-wall'
    const message = challenge.challenge
      ? `${challenge.hint || '页面需要人工完成验证'}。Weave 不会尝试绕过人机验证；请在同一窗格完成验证后重试。`
      : '页面要求登录。请在同一窗格完成登录后重试：登录态落在同一个持久会话里，不需要重新打开窗格。'
    audit({ action: 'doc.ingest', target: pageUrl, outcome: 'failed', detail: `needs-human:${reason}` })
    return {
      ok: false,
      needsHuman: true,
      reason,
      adapterId: adapter.id,
      url: pageUrl,
      title: pageTitle,
      challenge: {
        kind: challenge.kind ?? 'none',
        title: challenge.title ?? '',
        hint: challenge.hint ?? '',
      },
      message,
    }
  }

  // 4. 抽取。
  const extracted = await extractByAdapter(paneId, adapter, pageTitle)
  if (!extracted.ok) {
    audit({ action: 'doc.ingest', target: pageUrl, outcome: 'failed', detail: extracted.error })
    return {
      ok: false,
      error: String(extracted.error ?? '抽取失败'),
      adapterId: adapter.id,
      url: pageUrl,
    }
  }

  // 5. 切块。没有块 = 抽不到正文：如实返回空并说明，不写一条空事件。
  const chunked = chunkArticle(extracted.blocks)
  if (!chunked.chunks.length) {
    const hint =
      adapter.id === 'google-docs'
        ? 'Google Docs 用 canvas 渲染正文，DOM 里没有段落文本，所以抽不到正文（这是已知限制，不是网络错误）。'
        : `适配器 ${adapter.id} 抽不到正文段落。`
    audit({ action: 'doc.ingest', target: pageUrl, outcome: 'failed', detail: 'empty-extract' })
    return {
      ok: false,
      reason: 'empty-extract',
      adapterId: adapter.id,
      url: pageUrl,
      title: extracted.title || pageTitle,
      message: `${hint}可能原因：需要登录、需要滚动加载，或正文由 canvas 渲染。可以换一条规则包（extract.contentSelector / blockSelector），或先人工把页面内容展开后重试。`,
    }
  }

  const revision = await readRevision(paneId, adapter.revision)
  const contentHash = contentHashOf(chunked.chunks)
  const truncated = Boolean(chunked.truncated || extracted.truncated)
  const title = extracted.title || pageTitle || pageUrl

  // 6. 幂等：内容哈希没变就不写事件。判重基准是"同一 URL 最近一次摄入"。
  const previous = latestIngest(root, pageUrl)
  if (previous && previous.payload?.contentHash === contentHash) {
    audit({ action: 'doc.ingest', target: pageUrl, outcome: 'ok', detail: 'unchanged' })
    return {
      ok: true,
      unchanged: true,
      adapterId: adapter.id,
      title,
      chunkCount: chunked.chunks.length,
      url: pageUrl,
      version: Number(previous.payload?.version) || 1,
      seq: Number(previous.seq),
      contentHash,
    }
  }

  const version = previous ? (Number(previous.payload?.version) || 1) + 1 : 1
  const payload = {
    url: pageUrl,
    title,
    adapterId: adapter.id,
    chunks: chunked.chunks,
    chunkCount: chunked.chunks.length,
    contentHash,
    version,
    ...(revision ? { revision } : {}),
    ...(truncated ? { truncated: true } : {}),
  }

  let event
  try {
    event = folderCore.recordEvent(root, DOC_EVENT, payload)
  } catch (error) {
    return {
      ok: false,
      error: `写入知识库失败：${error.message}`,
      adapterId: adapter.id,
      url: pageUrl,
    }
  }

  audit({
    action: 'doc.ingest',
    target: pageUrl,
    outcome: 'ok',
    detail: `${chunked.chunks.length} chunks, v${version}`,
    meta: { adapterId: adapter.id, version },
  })

  // 7. 返回调用方需要的那几个字段 + 版本信息（MCP 工具原样透出）。
  return {
    ok: true,
    unchanged: false,
    adapterId: adapter.id,
    title,
    chunkCount: chunked.chunks.length,
    url: pageUrl,
    version,
    seq: Number(event.seq),
    contentHash,
    ...(revision ? { revision } : {}),
    ...(truncated ? { truncated: true } : {}),
  }
}

module.exports = {
  DOC_EVENT,
  CHUNK_LIMIT,
  DEFAULT_SETTLE_MS,
  builtinAdaptersDir,
  userAdaptersDir,
  listAdapters,
  getAdapter,
  findAdapter,
  validateAdapter,
  wildcardMatch,
  patternSpecificity,
  articleScript,
  splitSentences,
  chunkArticle,
  contentHashOf,
  listDocs,
  ingestUrl,
}
