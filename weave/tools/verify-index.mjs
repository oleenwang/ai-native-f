// M6 余项验收：全文倒排索引（纯 Node，不启动 Electron）。
//
// 这一层要证明的事，按重要性排：
//   1. 中文二元组真的能召回：搜"城市"必须命中含"城市夜景"的文档，且不靠词典分词。
//   2. 英文双路：整词命中（night）与二元组命中（melo → melody）走同一张 postings 表。
//   3. 增量真的只增量：加一个文件后 updateIndex 的 added 必须恰好是 1，且 builtAt
//      不变（= 没有全量重建），水位线随日志头推进、stale 随之消失。
//   4. 上限真的生效：>1MB 的文件不抽正文；单文档正文副本与 term 表都按上限截断并
//      如实标记，不静默。
//   5. 索引是派生物：日志被篡改时拒绝建索引；删掉的文档不会再被搜出来。
//
//   node tools/verify-index.mjs
//
// 退出码即结论：全过 0，有失败 1。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ingest = require('../electron/ingest.cjs')
const indexService = require('../electron/index-service.cjs')
const eventsLog = require('../electron/events-log.cjs')
const folderCore = require('../electron/folder-core.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const indexSource = fs.readFileSync(path.join(here, '..', 'electron', 'index-service.cjs'), 'utf8')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-index-'))

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

/** 直接读 events.log 原文，不复用被检查模块的读取逻辑。 */
function eventsOf(folder) {
  return fs
    .readFileSync(path.join(folder, '.folder', 'events.log'), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

/** 直接读 index.json 原文，断言落盘形态（而不是靠模块自己的 loadIndex）。 */
function indexFileOf(folder) {
  return JSON.parse(fs.readFileSync(indexService.indexPath(folder), 'utf8'))
}

function pathsOf(folder, query, options) {
  return indexService.searchIndex(folder, query, options).map((hit) => hit.path ?? hit.url)
}

// 长正文：让"命中位置前后各 60 字符"有真正的前文可以截，而不是永远从第 0 个字符开始。
const FILLER = '春风吹过屋檐，纸页翻动的声音。'.repeat(6)

async function main() {
  const vault = path.join(temp, 'vault')
  // 三份中英文混排的文本，每份有可区分的词：
  //   a.md 含"城市夜景"与英文 night；b.md 山川湖海；c.md 音乐旋律与 melody。
  writeFile(
    path.join(vault, 'a.md'),
    `${FILLER}城市夜景，灯光璀璨。The city night view is beautiful. 城市里有霓虹，夜幕下的街道很长。${FILLER}`,
  )
  writeFile(path.join(vault, 'b.md'), '山川湖海，田野辽阔。mountain river lake field.')
  writeFile(path.join(vault, 'c.md'), '音乐旋律与节奏。music melody rhythm tempo.')

  // ---- 场景一：摄入正文（ingest.extractText）--------------------------------
  check(
    // tokenize 不导出：它只被模块内部三个调用点使用，导出纯粹为了测试是可测量的 smell。
    // 切词行为改为通过 searchIndex 观察（见下方二元组召回）。
    'index-service 导出 buildIndex / updateIndex / searchIndex / indexStatus',
    ['buildIndex', 'updateIndex', 'searchIndex', 'indexStatus'].every(
      (name) => typeof indexService[name] === 'function',
    ),
  )

  const sourceNoComments = indexSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  check(
    'index-service.cjs 不 require electron（验收才能脱离桌面壳跑）',
    !/require\(\s*['"]electron['"]\s*\)/.test(sourceNoComments),
  )

  const first = await ingest.scanFolder(vault, { extractText: true })
  check(
    '开启 extractText 后首次扫描：created=3、content=3',
    first.ok === true && first.created === 3 && first.content === 3 && first.events === 6,
    `created=${first.created} content=${first.content} events=${first.events}`,
  )

  const contentEvents = eventsOf(vault).filter((event) => event.type === 'file.content')
  check(
    'file.content 的 payload 是 { path, text, truncated }',
    contentEvents.length === 3 &&
      contentEvents.every(
        (event) =>
          typeof event.payload.path === 'string' &&
          typeof event.payload.text === 'string' &&
          typeof event.payload.truncated === 'boolean',
      ),
    contentEvents.map((event) => `${event.payload.path}:${event.payload.text.length}`).join(' '),
  )

  // 幂等：同一个文件夹再按 extractText 扫一次，不该重复写正文。
  const second = await ingest.scanFolder(vault, { extractText: true })
  check(
    '重复抽取正文是幂等的：第二次扫描 content=0、零新事件',
    second.created === 0 && second.updated === 0 && second.deleted === 0 && second.content === 0,
    `created=${second.created} updated=${second.updated} content=${second.content}`,
  )

  // ---- 场景二：全量建索引 ---------------------------------------------------
  const before = indexService.indexStatus(vault)
  check(
    '建索引前 indexStatus 返回 built:false（不是报错）',
    before.built === false && before.docCount === 0 && before.termCount === 0 && before.stale === false,
    `built=${before.built} headSeq=${before.headSeq}`,
  )
  check('没有索引时检索返回空数组，而不是抛错', indexService.searchIndex(vault, '城市').length === 0)

  const built = indexService.buildIndex(vault)
  check(
    'buildIndex：docCount=3、termCount>0、水位线等于日志头',
    built.ok === true &&
      built.rebuilt === true &&
      built.docCount === 3 &&
      built.termCount > 0 &&
      built.lastProcessedSeq === eventsLog.head(vault).seq,
    `docCount=${built.docCount} termCount=${built.termCount} watermark=${built.lastProcessedSeq}`,
  )

  const file = indexService.indexPath(vault)
  check('索引落在 .folder/index.json', fs.existsSync(file) && file.endsWith(path.join('.folder', 'index.json')), file)

  const raw = indexFileOf(vault)
  check(
    'index.json 结构是 { version:1, builtAt, docCount, terms: { term: [docId] } }',
    raw.version === 1 &&
      typeof raw.builtAt === 'string' &&
      raw.docCount === 3 &&
      raw.terms &&
      Object.values(raw.terms).every((postings) => Array.isArray(postings) && postings.every(Number.isInteger)),
    `keys=${Object.keys(raw).join(',')} terms=${Object.keys(raw.terms).length}`,
  )
  check(
    '每条文档带 { id, kind, path|url, length }，且 kind 为 file/doc',
    raw.docs.length === 3 &&
      raw.docs.every(
        (doc) =>
          typeof doc.id === 'string' &&
          (doc.kind === 'file' ? typeof doc.path === 'string' : typeof doc.url === 'string') &&
          Number.isFinite(doc.length) &&
          doc.length > 0,
      ),
    raw.docs.map((doc) => `${doc.kind}:${doc.path ?? doc.url}`).join(' '),
  )
  check(
    '索引体积可控（这份语料 < 200KB）',
    built.sizeBytes > 0 && built.sizeBytes < 200_000,
    `${built.sizeBytes} bytes / ${built.docCount} docs / ${built.termCount} terms`,
  )

  // ---- 场景三：中文二元组召回 ----------------------------------------------
  // 切词是内部实现，不直接断言；用「检索能不能召回」来观察（契约层）
  const bigramRecall = ['城市', '夜景', '市夜'].map((query) => indexService.searchIndex(vault, query).length)
  check(
    '二元组召回：城市 / 夜景 / 市夜 都能召回同一篇',
    bigramRecall.every((count) => count === 1),
    bigramRecall.join(' '),
  )

  const cityHits = indexService.searchIndex(vault, '城市')
  check(
    '中文二元组召回：搜「城市」命中含「城市夜景」的 a.md，且不命中 b/c',
    cityHits.length === 1 && cityHits[0].path === 'a.md' && cityHits[0].kind === 'file',
    cityHits.map((hit) => `${hit.path}:${hit.score}`).join(' '),
  )
  check(
    'snippet 是命中位置前后各 60 字符，且包含命中词',
    cityHits[0].snippet.includes('城市') &&
      cityHits[0].snippet.startsWith('…') &&
      cityHits[0].snippet.endsWith('…') &&
      cityHits[0].snippet.length <= 60 + 2 + 60 + 2,
    `${cityHits[0].snippet.length} 字符：${cityHits[0].snippet}`,
  )

  // ---- 场景四：英文双路 -----------------------------------------------------
  const nightHits = indexService.searchIndex(vault, 'night')
  check(
    '英文整词召回：搜 night 命中 a.md（"The city night view"）',
    nightHits.length === 1 && nightHits[0].path === 'a.md',
    nightHits.map((hit) => hit.path).join(','),
  )
  check(
    '英文二元组兜底：搜 melo（不是词）靠 me/el/lo 命中 melody 所在的 c.md',
    pathsOf(vault, 'melo')[0] === 'c.md' && pathsOf(vault, 'melo').length >= 1,
    pathsOf(vault, 'melo').join(','),
  )
  check(
    '整词命中（b.md 的 field）排在只有二元组命中的文档之前',
    indexService.searchIndex(vault, 'field').map((hit) => hit.path)[0] === 'b.md',
    indexService.searchIndex(vault, 'field').map((hit) => `${hit.path}:${hit.score}`).join(' '),
  )

  // ---- 场景五：查询边界 -----------------------------------------------------
  check(
    'limit 生效：limit:1 只返回 1 条',
    indexService.searchIndex(vault, '城市 night', { limit: 1 }).length === 1,
    `${indexService.searchIndex(vault, '城市 night', { limit: 1 }).length} 条`,
  )
  check(
    '空查询 / 纯停用词返回空数组（不抛错、不返回全库）',
    indexService.searchIndex(vault, '   ').length === 0 && indexService.searchIndex(vault, 'the').length === 0,
  )
  check(
    '未命中的词返回空数组',
    indexService.searchIndex(vault, '量子引力波').length === 0,
  )

  // ---- 场景六：增量更新（水位线）-------------------------------------------
  const watermarkBefore = indexService.indexStatus(vault)
  writeFile(path.join(vault, 'd.md'), '沙漠驼铃与星空。desert camel bell under stars.')
  const third = await ingest.scanFolder(vault, { extractText: true })
  const statusAfterEvent = indexService.indexStatus(vault)
  check(
    '新文件 + 正文事件之后 stale=true（headSeq 变了）',
    third.created === 1 &&
      third.content === 1 &&
      statusAfterEvent.stale === true &&
      statusAfterEvent.headSeq > watermarkBefore.lastProcessedSeq,
    `stale=${statusAfterEvent.stale} head=${statusAfterEvent.headSeq} watermark=${statusAfterEvent.lastProcessedSeq}`,
  )

  const incremental = indexService.updateIndex(vault)
  check(
    'updateIndex 只增量：rebuilt=false、added=1、docCount 3→4',
    incremental.rebuilt === false &&
      incremental.updated === true &&
      incremental.added === 1 &&
      incremental.removed === 0 &&
      incremental.docCount === 4,
    `added=${incremental.added} removed=${incremental.removed} docCount=${incremental.docCount}`,
  )
  check(
    '增量没有全量重建：builtAt 保持不变、updatedAt 推进',
    incremental.builtAt === built.builtAt && incremental.updatedAt !== built.updatedAt,
    `builtAt=${incremental.builtAt} updatedAt=${incremental.updatedAt}`,
  )
  check(
    '增量后水位线追上日志头，stale=false，新文档可检索',
    indexService.indexStatus(vault).stale === false && pathsOf(vault, '沙漠')[0] === 'd.md',
    `stale=${indexService.indexStatus(vault).stale} 沙漠→${pathsOf(vault, '沙漠').join(',')}`,
  )

  const noop = indexService.updateIndex(vault)
  check(
    '没有新事件时 updateIndex 是空操作（added=0、updated=false）',
    noop.updated === false && noop.added === 0 && noop.docCount === 4,
    `updated=${noop.updated} added=${noop.added}`,
  )

  // ---- 场景七：云文档 chunk 进同一张倒排表 ---------------------------------
  // 直接写 doc.ingested：cloud-adapter 在真实摄入时写的就是这个结构（chunks 带 heading）。
  folderCore.recordEvent(vault, 'doc.ingested', {
    url: 'https://example.com/knowledge',
    title: '知识管理入门',
    adapterId: 'test-adapter',
    chunks: [
      { index: 0, heading: '第二大脑', text: '把知识写成卡片，让检索替代记忆，卡片之间互相链接。' },
      { index: 1, heading: '回顾', text: '每周回顾一次，防止知识只进不出。' },
    ],
    chunkCount: 2,
    contentHash: 'deadbeef',
    version: 1,
  })
  const docUpdate = indexService.updateIndex(vault)
  const docHits = indexService.searchIndex(vault, '卡片')
  check(
    'doc.ingested 的 chunk 与文件正文进同一张倒排表（kind=doc，带 url/title）',
    docUpdate.added === 1 &&
      docHits.length === 1 &&
      docHits[0].kind === 'doc' &&
      docHits[0].url === 'https://example.com/knowledge' &&
      docHits[0].title === '知识管理入门',
    `added=${docUpdate.added} hit=${docHits[0]?.kind}:${docHits[0]?.url}`,
  )
  check(
    'chunk 的 heading 也进了正文（搜章节标题「第二大脑」能命中）',
    pathsOf(vault, '第二大脑')[0] === 'https://example.com/knowledge',
    pathsOf(vault, '第二大脑').join(','),
  )
  check(
    '同一 URL 再摄入一次只替换、不新增（文档身份按 url 折叠）',
    (() => {
      folderCore.recordEvent(vault, 'doc.ingested', {
        url: 'https://example.com/knowledge',
        title: '知识管理入门',
        adapterId: 'test-adapter',
        chunks: [{ index: 0, heading: '第二大脑', text: '把知识写成卡片，并定期回顾。' }],
        chunkCount: 1,
        contentHash: 'cafebabe',
        version: 2,
      })
      const replaced = indexService.updateIndex(vault)
      return replaced.added === 0 && replaced.replaced === 1 && replaced.docCount === 5
    })(),
    'replaced=1',
  )

  // ---- 场景八：删除后不再被搜出来 -----------------------------------------
  fs.rmSync(path.join(vault, 'b.md'))
  const removedScan = await ingest.scanFolder(vault, { extractText: true })
  const removedUpdate = indexService.updateIndex(vault)
  check(
    '文件删除 → file.deleted 后增量移除该文档（removed=1），检索不到旧正文',
    removedScan.deleted === 1 &&
      removedUpdate.removed === 1 &&
      removedUpdate.docCount === 4 &&
      indexService.searchIndex(vault, '山川').length === 0,
    `deleted=${removedScan.deleted} removed=${removedUpdate.removed} docCount=${removedUpdate.docCount}`,
  )

  // ---- 场景九：上限 ---------------------------------------------------------
  // 1MB 以上的文件不抽正文（ingest 侧），因此也不会进索引。
  writeFile(path.join(vault, 'big.log'), 'x'.repeat(1_200_000))
  const bigScan = await ingest.scanFolder(vault, { extractText: true })
  const bigUpdate = indexService.updateIndex(vault)
  const bigDoc = indexFileOf(vault).docs.some((doc) => doc && doc.path === 'big.log')
  check(
    '超过 1MB 的文件不抽正文、不进索引（content=0、added=0）',
    bigScan.created === 1 && bigScan.content === 0 && bigUpdate.added === 0 && !bigDoc,
    `created=${bigScan.created} content=${bigScan.content} added=${bigUpdate.added}`,
  )

  // 单文档正文副本上限：索引里只留前 4096 字符（snippet 用），其余标记 textClipped。
  folderCore.recordEvent(vault, 'file.content', {
    path: 'long.md',
    text: '索引体积可控，正文副本有上限。'.repeat(700),
    truncated: false,
  })
  const longBuild = indexService.buildIndex(vault)
  const longDoc = indexFileOf(vault).docs.find((doc) => doc && doc.path === 'long.md')
  check(
    '单文档正文副本截到 4096 字符并标记 textClipped（索引不变成第二份正文）',
    longDoc !== undefined &&
      longDoc.text.length === indexService.LIMITS.maxDocText &&
      longDoc.textClipped === true &&
      longDoc.length > indexService.LIMITS.maxDocText,
    `stored=${longDoc?.text.length} length=${longDoc?.length} clipped=${longDoc?.textClipped}`,
  )
  check(
    '被裁掉的正文仍然能被检索到（postings 按全文建，不按副本建）',
    pathsOf(vault, '上限')[0] === 'long.md' && longBuild.docCount === 5,
    `docCount=${longBuild.docCount}`,
  )

  // term 表上限：用一个极小的 maxTerms 验证"到了上限就截断并如实标记"。
  const capped = indexService.buildIndex(vault, { maxTerms: 40 })
  check(
    'term 表上限生效：termCount ≤ 40 且 truncated.terms=true',
    capped.termCount <= 40 && capped.truncated.terms === true,
    `termCount=${capped.termCount}`,
  )
  const docCapped = indexService.buildIndex(vault, { maxDocs: 2 })
  check(
    '文档上限生效：docCount=2 且 truncated.docs=true',
    docCapped.docCount === 2 && docCapped.truncated.docs === true && docCapped.skippedDocs === 3,
    `docCount=${docCapped.docCount} skipped=${docCapped.skippedDocs}`,
  )
  const charCapped = indexService.buildIndex(vault, { maxIndexedChars: 500 })
  check(
    '全库正文预算生效：预算用尽后剩余文档不再进索引（truncated.chars=true）',
    charCapped.truncated.chars === true && charCapped.docCount === 4 && charCapped.skippedDocs === 1,
    `docCount=${charCapped.docCount} skipped=${charCapped.skippedDocs}`,
  )

  // 上限只是建索引时的参数，重建回默认值即可恢复完整索引。
  const rebuilt = indexService.buildIndex(vault)
  check(
    '按默认上限重建后索引恢复完整（docCount=5、无截断、stale=false、水印=日志头）',
    rebuilt.rebuilt === true &&
      rebuilt.docCount === 5 &&
      rebuilt.truncated.terms === false &&
      rebuilt.truncated.docs === false &&
      rebuilt.truncated.chars === false &&
      indexService.indexStatus(vault).stale === false,
    `docCount=${rebuilt.docCount} termCount=${rebuilt.termCount}`,
  )

  // ---- 场景十：索引是派生物，不是权威 -------------------------------------
  // 篡改 payload 之后，链校验失败，索引必须拒绝重建（否则会把篡改洗进检索结果）。
  const tampered = path.join(temp, 'tampered')
  writeFile(path.join(tampered, 'note.md'), '原始内容，城市夜景。')
  await ingest.scanFolder(tampered, { extractText: true })
  const logFile = path.join(tampered, '.folder', 'events.log')
  const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter((line) => line.trim())
  const lastEvent = JSON.parse(lines[lines.length - 1])
  lastEvent.payload.text = '被改过的内容，城市夜景。'
  lines[lines.length - 1] = JSON.stringify(lastEvent)
  fs.writeFileSync(logFile, lines.join('\n') + '\n', 'utf8')

  let tamperError = null
  try {
    indexService.buildIndex(tampered)
  } catch (error) {
    tamperError = error
  }
  check(
    '事件日志被篡改时拒绝建索引，并精确指出断在 seq（不把篡改洗进检索）',
    tamperError !== null &&
      tamperError.brokenAt === lines.length &&
      tamperError.reason === 'payloadHash' &&
      !fs.existsSync(indexService.indexPath(tampered)),
    `brokenAt=${tamperError?.brokenAt} reason=${tamperError?.reason}`,
  )

  // ---- 场景十一：MCP 工具面 -------------------------------------------------
  // 工具层只做编排：这里验证它真的把"建索引 / 检索"接上了，以及未建库时给提示而不是报错。
  const mcpTools = require('../electron/mcp-tools.cjs')
  const names = mcpTools.TOOLS.map((tool) => tool.name)
  check(
    'MCP 工具面广告 weave_index_build / weave_index_search，且说明「不依赖任何 AI 产品」',
    names.includes('weave_index_build') &&
      names.includes('weave_index_search') &&
      mcpTools.TOOLS.filter((tool) => tool.name.startsWith('weave_index_')).every(
        (tool) => /[\u4e00-\u9fa5]/.test(tool.description ?? '') && tool.description.includes('不依赖任何 AI 产品'),
      ),
    names.filter((name) => name.startsWith('weave_index_')).join(','),
  )

  const mcpVault = path.join(temp, 'mcp-vault')
  writeFile(path.join(mcpVault, 'note.md'), '城市夜景，街道很长。city night street.')
  const beforeInit = await mcpTools.dispatch('weave_index_build', { path: mcpVault })
  await mcpTools.dispatch('weave_folder_init', { path: mcpVault })
  const builtByTool = await mcpTools.dispatch('weave_index_build', { path: mcpVault, extractText: true })
  const searchedByTool = await mcpTools.dispatch('weave_index_search', { path: mcpVault, query: '城市' })
  const builtJson = JSON.parse(builtByTool.content?.[0]?.text ?? '{}')
  const searchedJson = JSON.parse(searchedByTool.content?.[0]?.text ?? '{}')
  check(
    'weave_index_build / weave_index_search 端到端：未建库时提示、建索引后搜到内容',
    JSON.parse(beforeInit.content?.[0]?.text ?? '{}').initialized === false &&
      builtJson.docCount === 1 &&
      builtJson.termCount > 0 &&
      searchedJson.count === 1 &&
      searchedJson.results[0].path === 'note.md' &&
      searchedJson.results[0].snippet.includes('城市'),
    `docCount=${builtJson.docCount} count=${searchedJson.count} snippet=${searchedJson.results?.[0]?.snippet}`,
  )
}

try {
  await main()
} catch (error) {
  results.push({ name: '未捕获异常', ok: false, detail: error.stack ?? error.message })
  console.error(`\n未捕获异常：${error.stack ?? error.message}`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

const passed = results.filter((result) => result.ok).length
const failed = results.filter((result) => !result.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${passed}/${results.length} index checks passed`)
process.exit(passed === results.length ? 0 : 1)
