// 全文倒排索引：让文件夹自带的检索从"按路径"走到"按内容"。
//
// 为什么单独一层，而不是塞进 folder-core：folder-core 的职责是"事件 → 投影"，
// 投影是从权威事件折出来的状态。倒排索引比它更外围——它只是检索视图，随时可以
// 删掉重建，不参与哈希链，也不进 projection.json。把它独立出来意味着：索引写坏
// 了、term 表爆了、切词策略改了，都只影响检索质量，动不到日志与投影的正确性。
//
// 三个设计决定：
//   1. bigram 而不是词典分词。中文没有空格，词典分词要么引入依赖、要么切错人名
//      地名；二元组（城市夜景 → 城市 / 市夜 / 夜景）不需要任何词典，"城市"两个字
//      一定能命中含"城市夜景"的文档。代价是 term 数量比词表多，所以有 20 万上限。
//      这和 search-pinyin.cjs 的拼音匹配是两件事：拼音是"读音 → 汉字"，这里是
//      "正文 → 词项"，两者互不替代。
//   2. 英文双路：整词 + 字母二元组都进同一张 postings 表。整词给精确召回，二元组
//      让 "melo" 这种前缀/拼写不全的查询也能命中 "melody"。中文按 bigram、英文按
//      词与 bigram，是同一套切分器的两种形态，不是两套索引。
//   3. 增量靠水位线：index.json 记 lastProcessedSeq，updateIndex 只折 headSeq 之后
//      的事件，绝不重扫全量日志。stale 的判定就是 headSeq !== lastProcessedSeq。
//
// 体积控制（索引是派生物，不能变成第二份正文副本）：
//   - 单文档只留正文前 4096 字符用于回显 snippet，更长的部分标记 textClipped；
//   - 全部文档的正文副本总预算 200 万字符，超出后新文档只留 512 字符；
//   - 单文档参与建索引的字符上界 20 万（防一条异常事件撑爆一次建索引）；
//   - 文档 2 万、term 20 万，超了就截断并如实标记，不静默。
//
// 本文件是纯 Node（不 require('electron')），tools/verify-index.mjs 因此能脱离
// 桌面壳直接跑。

const fs = require('node:fs')
const path = require('node:path')
const eventsLog = require('./events-log.cjs')

/** 索引文件名。和 projection.json 一样放在 .folder/ 里：知识随文件夹走。 */
const INDEX_FILE = 'index.json'

/** 索引 schema 版本。切分策略或结构一旦变，旧索引直接重建而不是硬读。 */
const VERSION = 1

const LIMITS = {
  /** 单文档存进索引的正文上限（字符），只用于回显 snippet。 */
  maxDocText: 4096,
  /** 索引内正文副本总预算（字符）。用完后的文档只留 512 字符。 */
  maxTextTotal: 2_000_000,
  /** 预算用完后单文档仍保留的正文（字符）：没有它连"开头片段"都给不出来。 */
  maxDocTextAfterBudget: 512,
  /** 单文档参与建索引的字符上界：一条畸形事件不该把一次建索引拖死。 */
  maxDocChars: 200_000,
  /**
   * 全库参与建索引的字符总量上界。
   *
   * 为什么"单文件 1MB + 2 万文档"不足以控体积：postings 的数量级是
   * 文档数 × 每文档 term 数，光靠 term 表上限压不住；这个总量上界才是"建索引
   * 的时间与内存有上限"的真正那一条。到顶之后剩余文档不再进索引，并如实标出
   * truncated.chars，不静默。
   *
   * 单文件 1MB 由 ingest 的 readTextPrefix 在源头把关；这里 20 万字符的第二道闸
   * 保证任何单文档最多 800KB（UTF-8 最坏 4 字节/字符），仍然在 1MB 之内。
   */
  maxIndexedChars: 40_000_000,
  /** 文档数上限，与 ingest 的 maxEntries 对齐。 */
  maxDocs: 20_000,
  /** term 表上限。二元组的组合数远大于词表，必须有个硬顶。 */
  maxTerms: 200_000,
  /** 单次检索默认返回条数。 */
  maxResults: 20,
  /** snippet：命中位置前后各 60 字符。 */
  snippetBefore: 60,
  snippetAfter: 60,
}

/**
 * CJK 区段。只收"会组成词的字"：CJK 统一表意、扩展 A、兼容表意、假名。
 * 刻意不收 0x3000–0x303F（中文标点）与全角符号：它们会和正文粘成一个假 bigram。
 */
const CJK_RANGES = [
  [0x3040, 0x30ff], // 平假名 + 片假名（日文同样没有空格，bigram 一样适用）
  [0x3400, 0x4dbf], // CJK 扩展 A
  [0x4e00, 0x9fff], // CJK 统一表意
  [0xf900, 0xfaff], // CJK 兼容表意
  [0x31f0, 0x31ff], // 片假名小写扩展
]

/**
 * 高频功能字不建 unigram。
 *
 * 它们没有区分度，却贡献最多 posting：一个"的"字能出现在几乎所有文档里，索引会为
 * 它保留一份和文档数一样长的数组。bigram 不受影响（"的是"这种 bigram 仍然建）。
 */
const CJK_UNIGRAM_STOP = new Set([
  ...'的了是在和有我你他她它们这那不一个上中下大小人也都就很到说要会可对把被让给与及或而但之于以为从们',
])

/** 英文停用词：同样只有"高频、无区分度"的那一小撮。 */
const LATIN_STOP = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'and', 'or', 'but', 'for', 'on', 'at', 'by', 'as', 'it', 'its', 'this', 'that', 'these',
  'those', 'with', 'from', 'not', 'no', 'you', 'we', 'they', 'he', 'she', 'i', 'do', 'does',
  'did', 'so', 'if', 'then', 'than', 'there', 'here', 'can', 'will', 'would', 'should',
  'could', 'has', 'have', 'had', 'which', 'who', 'what', 'when', 'where', 'how', 'all',
  'any', 'our', 'your', 'their', 'my', 'me', 'us', 'him', 'her', 'them', 'more', 'most',
  'some', 'such', 'only', 'own', 'same', 'too', 'very', 'just', 'also',
])

/** 词项权重：查询里 rare 的整词比高频单字更有说服力。 */
const WEIGHT = {
  cjkUnigram: 0.35,
  cjkBigram: 1,
  latinWord: 1,
  latinBigram: 0.4,
}

/** 事件类型常量：与 ingest.cjs / cloud-adapter.cjs 写出的类型保持同一字面量。 */
const CONTENT_EVENT = 'file.content'
const DOC_EVENT = 'doc.ingested'

/* ---------------------------------------------------------------------------
 * 切分
 * ------------------------------------------------------------------------- */

function isCjkChar(code) {
  for (const [start, end] of CJK_RANGES) {
    if (code >= start && code <= end) return true
  }
  return false
}

/**
 * 西文/数字词字符：ASCII 字母数字 + Latin-1/Latin Extended 字母。
 * 传进来的 code 必须已经小写化（大写 A–Z 折成 a–z），否则 0x41–0x5A 会落在
 * 区间外而把词切断。
 */
function isLatinChar(code) {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a) || (code >= 0xc0 && code <= 0x24f)
}

function lowerCode(code) {
  return code >= 0x41 && code <= 0x5a ? code + 32 : code
}

/**
 * 切词：返回 term -> 权重 的 Map。
 *
 * 同一段文本里同一个 term 可能出现多次（TF），这里只保留权重取最大的那一次：
 * 打分用的是"命中的 term 有多稀罕"，不是词频——把词频也落进索引会让每个 posting
 * 从数字变成"数字+计数"，体积翻倍而排序收益很小。
 *
 * 文档建索引与查询共用这一个函数：两边切法不一致，召回就会莫名其妙地漏。
 *
 * @param {string} text
 * @returns {Map<string, number>}
 */
function tokenize(text) {
  const terms = new Map()
  const value = String(text ?? '')
  const length = value.length

  const bump = (term, weight) => {
    const previous = terms.get(term)
    if (previous === undefined || weight > previous) terms.set(term, weight)
  }

  let index = 0
  while (index < length) {
    const code = value.charCodeAt(index)

    if (isCjkChar(code)) {
      // 连续 CJK 段：段内做 unigram + bigram，跨标点/空格的组合不算（"城，市"不是词）。
      const start = index
      while (index < length && isCjkChar(value.charCodeAt(index))) index += 1
      const run = value.slice(start, index)
      for (let offset = 0; offset < run.length; offset += 1) {
        const char = run[offset]
        if (!CJK_UNIGRAM_STOP.has(char)) bump(char, WEIGHT.cjkUnigram)
      }
      for (let offset = 0; offset + 1 < run.length; offset += 1) {
        bump(run.slice(offset, offset + 2), WEIGHT.cjkBigram)
      }
      continue
    }

    if (isLatinChar(lowerCode(code))) {
      const start = index
      while (index < length && isLatinChar(lowerCode(value.charCodeAt(index)))) index += 1
      const word = value.slice(start, index).toLowerCase()
      addLatinWord(word, bump)
      continue
    }

    index += 1
  }

  return terms
}

/**
 * 一个英文词进两路：整词（精确召回）+ 字母二元组（前缀/拼写不全也能召回）。
 *
 * 停用词连 bigram 一起跳过：the/a/of 的 bigram 同样没有区分度，只是白占 posting。
 * 超长"词"（例如一段没有空格的 base64）不整词入库，只留 bigram：整词 term 唯一、
 * 永远匹配不上，却会占掉 term 表。
 */
function addLatinWord(word, bump) {
  if (!word) return
  if (LATIN_STOP.has(word)) return
  if (word.length <= 64) bump(word, WEIGHT.latinWord)
  if (word.length >= 2 && word.length <= 32) {
    for (let offset = 0; offset + 1 < word.length; offset += 1) {
      bump(word.slice(offset, offset + 2), WEIGHT.latinBigram)
    }
  }
}

/* ---------------------------------------------------------------------------
 * 路径与索引文件
 * ------------------------------------------------------------------------- */

function resolveRoot(folder) {
  const raw = String(folder ?? '').trim()
  if (!raw) throw new Error('文件夹路径不能为空')
  return path.resolve(raw)
}

function indexPath(folder) {
  return path.join(path.dirname(eventsLog.eventsPath(resolveRoot(folder))), INDEX_FILE)
}

/** 建索引/更新索引要求目录真实存在：路径写错一个字母不该凭空造出一层 .folder。 */
function requireFolder(folder) {
  const root = resolveRoot(folder)
  let stat
  try {
    stat = fs.statSync(root)
  } catch {
    throw new Error(`文件夹不存在或不可读：${root}`)
  }
  if (!stat.isDirectory()) throw new Error(`不是目录：${root}`)
  return root
}

/**
 * 读索引。坏 JSON、版本不符一律当作"没有索引"：索引是派生物，重建比抢救便宜，
 * 也避免用一份半截的索引给出看似正常的结果。
 */
function loadIndex(folder) {
  const root = resolveRoot(folder)
  const file = indexPath(root)
  if (!fs.existsSync(file)) return null
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Number(parsed.version) !== VERSION) return null
  if (!parsed.terms || typeof parsed.terms !== 'object') return null
  if (!Array.isArray(parsed.docs)) return null
  return parsed
}

/** 先写临时文件再改名：半截 JSON 会让读者连"重建一次"都想不到。 */
function persist(root, index) {
  const file = indexPath(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = file + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify(index), 'utf8')
  fs.renameSync(temporary, file)
  return fs.statSync(file).size
}

/** 事件日志校验：往一条坏链上建索引等于把篡改"洗"进检索结果。 */
function verifyRoot(root) {
  const report = eventsLog.verify(root)
  if (!report.ok) {
    const failure = new Error(
      `事件日志在 seq ${report.brokenAt} 处断裂（${report.reason}），拒绝建索引：${report.detail ?? ''}`,
    )
    failure.brokenAt = report.brokenAt
    failure.reason = report.reason
    throw failure
  }
  return report
}

/* ---------------------------------------------------------------------------
 * 文档：从事件折出"可索引的正文"
 * ------------------------------------------------------------------------- */

/**
 * 云文档 chunk 拼回正文。
 *
 * heading 也要进正文：章节标题往往是用户唯一记得的那几个词，而 cloud-adapter 刻意
 * 不把它重复进 chunk.text（见 chunkArticle 的注释），拼回时补上正好互补。
 *
 * @param {Array<{ index?: number, heading?: string, text?: string }>} chunks
 */
function chunksToText(chunks) {
  if (!Array.isArray(chunks)) return ''
  const parts = []
  for (const chunk of chunks) {
    if (!chunk || typeof chunk.text !== 'string') continue
    const body = chunk.text.trim()
    if (!body) continue
    const heading = typeof chunk.heading === 'string' ? chunk.heading.trim() : ''
    parts.push(heading ? `${heading}\n${body}` : body)
  }
  return parts.join('\n\n')
}

/** 相对路径归一：事件里本来就存正斜杠，这里只兜底反斜杠与前后空白。 */
function normalizePath(value) {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
}

/** 一条事件 → 一份文档（或 null：这条事件不产生可索引内容）。 */
function docFromEvent(event) {
  const payload = event?.payload ?? {}
  if (event?.type === DOC_EVENT) {
    const url = String(payload.url ?? '').trim()
    if (!url) return null
    const text = chunksToText(payload.chunks)
    if (!text) return null
    const title = String(payload.title ?? '').trim()
    return { id: `doc:${url}`, kind: 'doc', url, text, ...(title ? { title } : {}) }
  }
  if (event?.type === CONTENT_EVENT) {
    const filePath = normalizePath(payload.path)
    if (!filePath) return null
    const text = typeof payload.text === 'string' ? payload.text : ''
    if (!text) return null
    return { id: `file:${filePath}`, kind: 'file', path: filePath, text, ...(payload.truncated ? { truncated: true } : {}) }
  }
  return null
}

/**
 * 把事件按顺序折成"当前活着的文档"。
 *
 * 折叠规则与 folder-core 的 tombstone / move 语义保持一致：
 *   - file.content：同一路径后到的事件覆盖先到的（文件被改过）；
 *   - file.deleted：删掉该路径的文档（检索默认不返回墓碑下的旧正文）；
 *   - file.moved：身份跟着路径走，postings 里的"位置"不变，只换 id/path；
 *   - doc.ingested：同一 URL 后到的事件覆盖（等价于 cloud-adapter 的 latest-per-url）。
 *
 * 只有 file.created / file.updated 而没有 file.content 的文件不会进索引：索引记的是
 * 正文，没有正文就没有可检索的内容（正文抽取开关见 ingest 的 extractText）。
 *
 * @param {Array<object>} events
 * @returns {Map<string, object>}
 */
function foldDocuments(events) {
  const state = new Map()
  for (const event of events) {
    const payload = event?.payload ?? {}
    switch (event?.type) {
      case CONTENT_EVENT:
      case DOC_EVENT: {
        const doc = docFromEvent(event)
        if (doc) state.set(doc.id, doc)
        break
      }
      case 'file.deleted': {
        const filePath = normalizePath(payload.path)
        if (filePath) state.delete(`file:${filePath}`)
        break
      }
      case 'file.moved': {
        const from = normalizePath(payload.from)
        const to = normalizePath(payload.to)
        if (!from || !to) break
        const doc = state.get(`file:${from}`)
        state.delete(`file:${from}`)
        if (doc) state.set(`file:${to}`, { ...doc, id: `file:${to}`, path: to })
        break
      }
      default:
        break
    }
  }
  return state
}

/* ---------------------------------------------------------------------------
 * 建索引
 * ------------------------------------------------------------------------- */

function limitsOf(overrides) {
  const source = overrides && typeof overrides === 'object' ? overrides : {}
  const limits = { ...LIMITS }
  for (const key of Object.keys(LIMITS)) {
    const value = Number(source[key])
    if (Number.isFinite(value) && value > 0) limits[key] = Math.trunc(value)
  }
  return limits
}

/** 建索引时的可变上下文：docs/terms 是最终结构，其余是账本。 */
function createContext(limits) {
  return {
    limits,
    docs: [],
    terms: {},
    termCount: 0,
    textRemaining: limits.maxTextTotal,
    indexedRemaining: limits.maxIndexedChars,
    termCapHit: false,
    docCapHit: false,
    charCapHit: false,
  }
}

/**
 * 把一份文档写进倒排表，返回落在 docs 数组里的位置。
 *
 * posting 存的是文档在 docs 数组里的下标（数字），不是路径字符串：后者会让每个
 * posting 都背一份路径，索引体积直接被路径长度绑死。代价是删文档时会留下空洞，
 * 空洞在下次全量重建时自然消失（见 updateIndex 的说明）。
 *
 * @returns {number} 文档位置，-1 表示被文档上限挡住没进索引
 */
function encodeDoc(context, doc) {
  if (context.docs.length >= context.limits.maxDocs) {
    context.docCapHit = true
    return -1
  }

  const text = String(doc.text ?? '').slice(0, context.limits.maxDocChars)
  if (!text) return -1
  if (text.length > context.indexedRemaining) {
    // 全库正文预算到顶：宁可不索引，也不做"只索引半篇"——半篇会让搜索结果
    // 看起来像文档缺内容。预算与已有索引都如实报到 truncated.chars 里。
    context.charCapHit = true
    return -1
  }
  context.indexedRemaining -= text.length

  const tokens = tokenize(text)

  // 正文副本只为 snippet 服务：总量有预算，用完后退到"只留开头 512 字符"。
  const allowance = context.textRemaining > 0
    ? Math.min(text.length, context.limits.maxDocText, context.textRemaining)
    : Math.min(text.length, context.limits.maxDocTextAfterBudget)
  const stored = text.slice(0, allowance)
  context.textRemaining -= stored.length

  const position = context.docs.length
  const entry = {
    id: doc.id,
    kind: doc.kind === 'doc' ? 'doc' : 'file',
    ...(doc.kind === 'doc' ? { url: doc.url } : { path: doc.path }),
    ...(doc.title ? { title: doc.title } : {}),
    length: text.length,
    text: stored,
    ...(stored.length < text.length ? { textClipped: true } : {}),
    ...(doc.truncated ? { truncated: true } : {}),
  }
  context.docs.push(entry)

  for (const term of tokens.keys()) {
    let postings = context.terms[term]
    if (!postings) {
      if (context.termCount >= context.limits.maxTerms) {
        // 到了 term 表上限：新 term 不再收，已有 term 继续收 posting。
        // 静默丢弃会让"为什么搜不到"无从解释，所以用 termCapHit 如实报出来。
        context.termCapHit = true
        continue
      }
      postings = context.terms[term] = []
      context.termCount += 1
    }
    postings.push(position)
  }

  return position
}

function liveDocCount(docs) {
  let count = 0
  for (const doc of docs) if (doc) count += 1
  return count
}

/**
 * 全量建索引：扫 events.log 里所有 file.content 与 doc.ingested 事件。
 *
 * 先 verify 再读：拿一条已被篡改的日志建索引，等于把篡改洗进检索结果；宁可拒绝
 * 建，也不能产出无法自证来源的排序。
 *
 * @param {string} folder
 * @param {{ maxDocs?: number, maxTerms?: number, maxDocText?: number, maxIndexedChars?: number }} [options]
 *   上限可覆盖（验收脚本用它验证上限真的生效，不必造 20 万条 term）。上限会随索引
 *   一起持久化，增量更新沿用同一套，不会出现"建的时候截断、补的时候又放开"。
 */
function buildIndex(folder, options = {}) {
  const root = requireFolder(folder)
  const report = verifyRoot(root)
  const limits = limitsOf(options)
  const context = createContext(limits)

  const state = foldDocuments(eventsLog.read(root))
  let skippedDocs = 0
  for (const doc of state.values()) {
    if (encodeDoc(context, doc) < 0) skippedDocs += 1
  }

  const now = new Date().toISOString()
  const index = {
    version: VERSION,
    builtAt: now,
    updatedAt: now,
    // 水位线：这份索引已经折到事件日志的哪一条。增量更新只处理它之后的。
    lastProcessedSeq: report.headSeq,
    docCount: liveDocCount(context.docs),
    termCount: context.termCount,
    // 已索引的正文总量：增量更新时用它把"还剩多少预算"算准，而不是每次从头累加。
    indexedChars: sumDocLengths(context.docs),
    limits,
    docs: context.docs,
    terms: context.terms,
  }
  const sizeBytes = persist(root, index)

  return {
    ok: true,
    folder: root,
    rebuilt: true,
    updated: false,
    added: index.docCount,
    removed: 0,
    replaced: 0,
    skippedDocs,
    docCount: index.docCount,
    termCount: index.termCount,
    builtAt: index.builtAt,
    updatedAt: index.updatedAt,
    lastProcessedSeq: index.lastProcessedSeq,
    headSeq: report.headSeq,
    sizeBytes,
    truncated: { docs: context.docCapHit, terms: context.termCapHit, chars: context.charCapHit },
  }
}

/** 活文档的正文长度之和（字符）。 */
function sumDocLengths(docs) {
  let total = 0
  for (const doc of docs) if (doc) total += Number(doc.length) || 0
  return total
}

/* ---------------------------------------------------------------------------
 * 增量更新
 * ------------------------------------------------------------------------- */

/**
 * 增量更新：只折水位线之后的新事件。
 *
 * 为什么不是"每次重建"：重建要把全部正文重新切一遍，正文总量一旦上百万字符，
 * 一次检索前的更新就会变成秒级等待。水位线让它和"新增了多少事件"成正比，而不是
 * 和"库里有多大"成正比。
 *
 * 删除/替换会在 docs 数组里留下空洞（posting 是数组下标，重排等于重写整个倒排表）。
 * 空洞不参与检索，下次全量 rebuild 时自然消失——用一点体积换"增量不必全量"。
 *
 * @param {string} folder
 * @returns {object} 与 buildIndex 同形的摘要，外加 added/removed/replaced
 */
function updateIndex(folder) {
  const root = requireFolder(folder)
  const report = verifyRoot(root)
  const head = report.headSeq

  const existing = loadIndex(root)
  if (!existing) return buildIndex(root)

  const last = Number(existing.lastProcessedSeq) || 0
  if (head <= last) {
    // 水位线与日志头一致：没有新事件，什么都不写（连 index.json 都不重写）。
    return {
      ok: true,
      folder: root,
      rebuilt: false,
      updated: false,
      added: 0,
      removed: 0,
      replaced: 0,
      skippedDocs: 0,
      docCount: Number(existing.docCount) || 0,
      termCount: Object.keys(existing.terms).length,
      builtAt: existing.builtAt ?? null,
      updatedAt: existing.updatedAt ?? null,
      lastProcessedSeq: last,
      headSeq: head,
      sizeBytes: fs.existsSync(indexPath(root)) ? fs.statSync(indexPath(root)).size : 0,
      truncated: { docs: false, terms: false, chars: false },
    }
  }

  const limits = limitsOf(existing.limits)
  const terms = existing.terms && typeof existing.terms === 'object' ? existing.terms : {}
  const docs = Array.isArray(existing.docs) ? existing.docs.slice() : []

  // 现状：id -> 位置。空洞（null）不参与。
  const positionOf = new Map()
  docs.forEach((doc, position) => {
    if (doc && typeof doc.id === 'string') positionOf.set(doc.id, position)
  })

  // 折出新事件之后每个受影响的文档最终是什么样。
  const state = new Map()
  for (const [id, position] of positionOf) state.set(id, docs[position])
  const touched = new Set()
  const fresh = eventsLog.read(root).filter((event) => Number(event.seq) > last)
  for (const event of fresh) {
    const payload = event?.payload ?? {}
    switch (event?.type) {
      case CONTENT_EVENT:
      case DOC_EVENT: {
        const doc = docFromEvent(event)
        if (!doc) break
        state.set(doc.id, doc)
        touched.add(doc.id)
        break
      }
      case 'file.deleted': {
        const filePath = normalizePath(payload.path)
        if (!filePath) break
        state.delete(`file:${filePath}`)
        touched.add(`file:${filePath}`)
        break
      }
      case 'file.moved': {
        const from = normalizePath(payload.from)
        const to = normalizePath(payload.to)
        if (!from || !to) break
        const doc = state.get(`file:${from}`)
        state.delete(`file:${from}`)
        touched.add(`file:${from}`)
        if (doc) {
          state.set(`file:${to}`, { ...doc, id: `file:${to}`, path: to })
          touched.add(`file:${to}`)
        }
        break
      }
      default:
        // file.created / file.updated 等不直接产生正文：只推进水位线，不改文档集。
        break
    }
  }

  // 只重建被 touched 的文档：其余 postings 原样保留——这就是"增量"。
  const deadPositions = new Set()
  const replacementPositions = new Set()
  let removed = 0
  let replaced = 0

  for (const id of touched) {
    if (state.has(id)) continue
    const position = positionOf.get(id)
    if (position === undefined) continue
    deadPositions.add(position)
    docs[position] = null
    positionOf.delete(id)
    removed += 1
  }

  const pendingReplace = []
  const pendingAppend = []
  for (const id of touched) {
    if (!state.has(id)) continue
    const position = positionOf.get(id)
    if (position === undefined) pendingAppend.push(state.get(id))
    else pendingReplace.push({ id, position, doc: state.get(id) })
  }

  // 一次遍历把所有需要重算的位置从 postings 里摘掉；随后再统一把新 posting 加回去。
  if (deadPositions.size || pendingReplace.length) {
    const stale = new Set(deadPositions)
    for (const item of pendingReplace) stale.add(item.position)
    for (const term of Object.keys(terms)) {
      const postings = terms[term]
      if (!Array.isArray(postings)) {
        delete terms[term]
        continue
      }
      const kept = postings.filter((position) => !stale.has(position))
      if (kept.length) terms[term] = kept
      else delete terms[term]
    }
  }

  // 正文预算按"索引里当前还剩多少"重算，而不是累减：替换与删除会归还空间。
  let storedChars = 0
  for (const doc of docs) if (doc) storedChars += String(doc.text ?? '').length
  const context = {
    limits,
    docs,
    terms,
    termCount: Object.keys(terms).length,
    textRemaining: Math.max(0, limits.maxTextTotal - storedChars),
    indexedRemaining: Math.max(0, limits.maxIndexedChars - sumDocLengths(docs)),
    termCapHit: false,
    docCapHit: false,
    charCapHit: false,
  }

  for (const item of pendingReplace) {
    // 位置保持不变：条目覆盖即可，postings 已经在上面摘干净。被索引预算挡掉时
    // 这个位置保持空洞——检索不会再命中它，但它也不占 term 表。
    if (encodeDocAt(context, item.doc, item.position)) replaced += 1
    else {
      docs[item.position] = null
      removed += 1
    }
  }

  let added = 0
  let skippedDocs = 0
  for (const doc of pendingAppend) {
    if (encodeDoc(context, doc) < 0) skippedDocs += 1
    else added += 1
  }

  const now = new Date().toISOString()
  const index = {
    version: VERSION,
    builtAt: existing.builtAt ?? now,
    updatedAt: now,
    lastProcessedSeq: head,
    docCount: liveDocCount(docs),
    termCount: Object.keys(terms).length,
    indexedChars: sumDocLengths(docs),
    limits,
    docs,
    terms,
  }
  const sizeBytes = persist(root, index)

  return {
    ok: true,
    folder: root,
    rebuilt: false,
    updated: true,
    added,
    removed,
    replaced,
    skippedDocs,
    docCount: index.docCount,
    termCount: index.termCount,
    builtAt: index.builtAt,
    updatedAt: index.updatedAt,
    lastProcessedSeq: index.lastProcessedSeq,
    headSeq: head,
    sizeBytes,
    truncated: { docs: context.docCapHit, terms: context.termCapHit, chars: context.charCapHit },
  }
}

/**
 * 在指定位置写入一份文档（增量替换用）。
 *
 * 与 encodeDoc 的唯一差别是位置由调用方给定：替换必须落在原位，否则旧位置会变成
 * 空洞而 postings 又要整体重排。位置既然已经存在，就不再受文档数上限约束。
 */
function encodeDocAt(context, doc, position) {
  const text = String(doc.text ?? '').slice(0, context.limits.maxDocChars)
  if (!text) return false
  if (text.length > context.indexedRemaining) {
    context.charCapHit = true
    return false
  }
  context.indexedRemaining -= text.length
  const tokens = tokenize(text)
  const allowance = context.textRemaining > 0
    ? Math.min(text.length, context.limits.maxDocText, context.textRemaining)
    : Math.min(text.length, context.limits.maxDocTextAfterBudget)
  const stored = text.slice(0, allowance)
  context.textRemaining -= stored.length

  context.docs[position] = {
    id: doc.id,
    kind: doc.kind === 'doc' ? 'doc' : 'file',
    ...(doc.kind === 'doc' ? { url: doc.url } : { path: doc.path }),
    ...(doc.title ? { title: doc.title } : {}),
    length: text.length,
    text: stored,
    ...(stored.length < text.length ? { textClipped: true } : {}),
    ...(doc.truncated ? { truncated: true } : {}),
  }

  for (const term of tokens.keys()) {
    let postings = context.terms[term]
    if (!postings) {
      if (context.termCount >= context.limits.maxTerms) {
        context.termCapHit = true
        continue
      }
      postings = context.terms[term] = []
      context.termCount += 1
    }
    postings.push(position)
  }
  return true
}

/* ---------------------------------------------------------------------------
 * 状态与检索
 * ------------------------------------------------------------------------- */

/**
 * 索引状态。
 *
 * stale 的判据刻意只有一条：events-log.head(folder).seq 与索引记的水位线不一致。
 * 不比较 mtime、不比较文件大小——那两种都可能在"日志变了但索引碰巧一样大"时骗人。
 *
 * @returns {{ built: boolean, docCount: number, termCount: number, builtAt: string|null,
 *             stale: boolean, headSeq: number, lastProcessedSeq: number, sizeBytes: number }}
 */
function indexStatus(folder) {
  const root = resolveRoot(folder)
  // head() 会完整读一遍日志：日志本身坏了就该把错误抛出去，而不是报一个假的 stale。
  const headSeq = eventsLog.head(root).seq
  const file = indexPath(root)
  const existing = loadIndex(root)
  if (!existing) {
    return {
      built: false,
      docCount: 0,
      termCount: 0,
      builtAt: null,
      stale: false,
      headSeq,
      lastProcessedSeq: 0,
      sizeBytes: fs.existsSync(file) ? fs.statSync(file).size : 0,
      version: VERSION,
    }
  }
  const lastProcessedSeq = Number(existing.lastProcessedSeq) || 0
  return {
    built: true,
    docCount: Number(existing.docCount) || 0,
    termCount: Object.keys(existing.terms).length,
    builtAt: existing.builtAt ?? null,
    stale: headSeq !== lastProcessedSeq,
    headSeq,
    lastProcessedSeq,
    sizeBytes: fs.existsSync(file) ? fs.statSync(file).size : 0,
    version: VERSION,
  }
}

/**
 * 片段：命中位置前后各 60 字符。
 *
 * 命中词按"最先出现"的那个算：多词查询时用户最关心的是第一个词出现的地方。
 * 若命中词落在被 textClipped 掉的正文里（索引只留前 4096 字符），退回开头片段并
 * 保留省略号——这比返回一个不包含命中词的"片段"更诚实，也标出了正文被截断。
 */
function snippetOf(doc, matchedTerms, limits) {
  const text = String(doc.text ?? '')
  const whole = text.replace(/\s+/g, ' ').trim()
  const fallback = () => {
    const head = whole.slice(0, limits.snippetBefore + limits.snippetAfter)
    return head + (head.length < whole.length ? '…' : '')
  }
  if (!text) return String(doc.title ?? doc.path ?? doc.url ?? '')

  const lowered = text.toLowerCase()
  let bestIndex = -1
  let bestTerm = ''
  for (const term of matchedTerms) {
    const at = lowered.indexOf(term)
    if (at >= 0 && (bestIndex < 0 || at < bestIndex)) {
      bestIndex = at
      bestTerm = term
    }
  }
  if (bestIndex < 0) return fallback()

  const start = Math.max(0, bestIndex - limits.snippetBefore)
  const end = Math.min(text.length, bestIndex + bestTerm.length + limits.snippetAfter)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return (start > 0 ? '…' : '') + body + (end < text.length ? '…' : '')
}

/**
 * 检索。
 *
 * 打分：命中 term 的 idf 之和 × 覆盖率 ÷ 长度归一。
 *   - idf（ln(1 + N/(1+df))）让稀有 term 更有说服力："城市"比"的"值钱；
 *   - 覆盖率（命中权重 / 查询权重）让"命中全部查询词"的文档排在"只命中一个"的前面；
 *   - 长度归一（1 + log10(1+length)）压住长文档：同样命中一个词，短文更可能真的
 *     在讲这件事。
 *
 * 语义是 OR 而不是 AND：bigram 查询天然是多 term 的，"城市"查询会同时产生
 * 城 / 城市 / 市 三个 term，要求全中等于要求字面完全一致，会把"城市规划"漏掉。
 *
 * 纯读：索引不存在就返回空数组，不隐式写盘。需要"先建再搜"的调用方（MCP 工具）
 * 自己看 indexStatus 决定，读操作不该有写副作用。
 *
 * @param {string} folder
 * @param {string} query
 * @param {{ limit?: number }} [options]
 * @returns {Array<{ id: string, kind: 'file'|'doc', path?: string, url?: string,
 *   title?: string, score: number, snippet: string, matchedTerms: number }>}
 */
function searchIndex(folder, query, options = {}) {
  const root = resolveRoot(folder)
  const index = loadIndex(root)
  if (!index) return []

  const queryTerms = tokenize(query)
  if (!queryTerms.size) return []

  const docs = index.docs
  const terms = index.terms
  const docCount = Math.max(1, Number(index.docCount) || 0)
  const limits = limitsOf(Number.isFinite(Number(options?.limit)) ? { maxResults: options.limit } : {})

  // 先算出每个查询 term 的 idf，再累加每个候选文档的命中权重。
  const contributions = []
  let queryWeight = 0
  for (const [term, weight] of queryTerms) {
    const postings = terms[term]
    if (!Array.isArray(postings) || !postings.length) continue
    const idf = Math.log(1 + docCount / (1 + postings.length))
    queryWeight += weight * idf
    contributions.push({ term, weight: weight * idf, postings })
  }
  if (!contributions.length || queryWeight <= 0) return []

  const hits = new Map()
  for (const contribution of contributions) {
    for (const position of contribution.postings) {
      if (!Number.isInteger(position) || !docs[position]) continue
      hits.set(position, (hits.get(position) ?? 0) + contribution.weight)
    }
  }

  const ranked = []
  for (const [position, weightSum] of hits) {
    const doc = docs[position]
    const coverage = weightSum / queryWeight
    const length = Math.max(1, Number(doc.length) || 1)
    const score = (weightSum * coverage) / (1 + Math.log10(1 + length))
    ranked.push({ position, doc, score })
  }

  ranked.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    const leftLength = Number(left.doc.length) || 0
    const rightLength = Number(right.doc.length) || 0
    if (leftLength !== rightLength) return leftLength - rightLength
    return String(left.doc.id) < String(right.doc.id) ? -1 : 1
  })

  return ranked.slice(0, limits.maxResults).map(({ position, doc, score }) => {
    // 只为进入结果的文档反查命中词：候选集可能有几千条，全查一遍没必要。
    const matched = []
    for (const contribution of contributions) {
      if (contribution.postings.includes(position)) matched.push(contribution.term)
    }
    return {
      id: String(doc.id),
      kind: doc.kind === 'doc' ? 'doc' : 'file',
      ...(doc.kind === 'doc' ? { url: doc.url } : { path: doc.path }),
      ...(doc.title ? { title: doc.title } : {}),
      score: Number(score.toFixed(6)),
      snippet: snippetOf(doc, matched, limits),
      matchedTerms: matched.length,
    }
  })
}

module.exports = {
  buildIndex,
  updateIndex,
  searchIndex,
  indexStatus,
  tokenize,
  INDEX_FILE,
  VERSION,
  LIMITS,
  indexPath,
}
