// M3 搜索验收：只跑纯 Node，不启动 Electron。
//
// 覆盖三层：
//   1. 拼音内核（search-pinyin.cjs）：全拼 / 首字母 / 混拼 / 大小写 / 多音字 / 高亮范围
//   2. 文件名搜索（search-service.cjs mode=name）：子串 OR 拼音，且不碰内容
//   3. 内容搜索（mode=content / all）：命中片段、行号、编码、二进制跳过、上限与取消
//
// 所有断言都跑真实临时目录 + 真实文件，不 mock 文件系统。
//
//   node weave/tools/verify-search.mjs
//
// 退出码即结论：全过 0，有失败 1。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pinyin = require('../electron/search-pinyin.cjs')
const search = require('../electron/search-service.cjs')

const results = []

function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function rangesOf(matched) {
  return matched.matched ? JSON.stringify(matched.ranges) : '(未命中)'
}

function slices(name, ranges) {
  return ranges.map(([start, end]) => name.slice(start, end)).join('|')
}

function hasHit(hits, fileName, where) {
  return hits.some((hit) => hit.name === fileName && (!where || hit.where === where))
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// --- 只依赖 Node 文本解码能力的两项内容编码测试 -------------------------
let gb18030Support = true
try {
  new TextDecoder('gb18030')
} catch {
  gb18030Support = false
}

// --- 临时目录 ------------------------------------------------------------
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-search-'))
const root = path.join(temp, 'tree')
fs.mkdirSync(root, { recursive: true })

const write = (name, content) => fs.writeFileSync(path.join(root, name), content)
write('城市夜景.md', '')
write('产品设计.md', '')
write('项目-城市-清单.md', '')
write('notes-城市.txt', '')
write(
  'readme.txt',
  ['# Readme', '这是城市的说明，第二行。', '第三行。'].join('\n') + '\n',
)
write('e-alpha.txt', 'plain\n')
write('e-beta.txt', 'plain\n')
// 二进制：开头有 NUL，内容里恰好有「城市」，绝不能被当成文本命中。
fs.writeFileSync(
  path.join(root, 'binary.bin'),
  Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from('城市', 'utf8'), Buffer.from([0x00])]),
)
// GBK（GB18030 兼容）编码的「城市」：UTF-8 读会变成替换字符，走解码回退才命中。
if (gb18030Support) {
  fs.writeFileSync(path.join(root, 'gbk.txt'), Buffer.from([0xb3, 0xc7, 0xca, 0xd0, 0x0a]))
}
// 带 BOM 的 UTF-8。
fs.writeFileSync(path.join(root, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('城市记录\n', 'utf8')]))
// 带 BOM 的 UTF-16LE：满屏 NUL，但它是文本，不能被当二进制跳过。
fs.writeFileSync(
  path.join(root, 'utf16.txt'),
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('城市记录\n', 'utf16le')]),
)
// SKIP_DIRS 里的目录：能被看见才算 bug。
fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
fs.writeFileSync(path.join(root, 'node_modules', '城市.md'), '')

let sequence = 0

/** 跑一次搜索，收集流式命中和结束时摘要。 */
function run(options) {
  return new Promise((resolve) => {
    const hits = []
    let done = null
    const result = search.start({
      id: `verify-${(sequence += 1)}`,
      root,
      ...options,
      onHit: (hit) => hits.push(hit),
      onDone: (summary) => {
        done = summary
        resolve({ hits, done })
      },
    })
    if (!result.ok) resolve({ hits, done, error: result.error })
  })
}

try {
  // --- 1. 拼音内核 ------------------------------------------------------
  const stats = pinyin.STATS
  console.log(
    `拼音表：${stats.characters} 字 / ${stats.readings} 读音 / ${stats.syllables} 音节 / ${stats.tableBytes} bytes`,
  )
  check('拼音表覆盖 ≥ 3500 个常用汉字', stats.characters >= 3500, `${stats.characters} 字`)

  const full = pinyin.match('城市夜景', 'chengshi')
  check(
    '全拼 chengshi 命中城市夜景，ranges=[[0,2]]',
    full.matched && JSON.stringify(full.ranges) === '[[0,2]]',
    rangesOf(full),
  )

  const initials = pinyin.match('城市夜景', 'cs')
  check(
    '首字母 cs 命中城市夜景，ranges=[[0,2]]',
    initials.matched && JSON.stringify(initials.ranges) === '[[0,2]]',
    rangesOf(initials),
  )

  const mixed = pinyin.match('城市夜景', 'csh')
  check(
    '混拼 csh（首字母 + 半截音节）命中城市夜景',
    mixed.matched && JSON.stringify(mixed.ranges) === '[[0,2]]',
    rangesOf(mixed),
  )

  const mixedFull = pinyin.match('城市夜景', 'chengsh')
  check(
    '混拼 chengsh（全拼 + 半截尾音节）命中城市夜景',
    mixedFull.matched && JSON.stringify(mixedFull.ranges) === '[[0,2]]',
    rangesOf(mixedFull),
  )

  const multi = pinyin.match('城市夜景', 'chengshiye')
  check(
    '全拼 chengshiye 命中城市夜景，ranges 覆盖 城市夜 [[0,3]]',
    multi.matched &&
      JSON.stringify(multi.ranges) === '[[0,3]]' &&
      '城市夜景'.slice(0, 3) === '城市夜',
    rangesOf(multi),
  )

  const upper = pinyin.match('城市夜景', 'CS')
  check('查询大小写不敏感（CS）', upper.matched, rangesOf(upper))

  const literal = pinyin.match('readme.txt', 'README')
  check(
    '非中文按子串匹配且大小写不敏感（README -> readme.txt）',
    literal.matched && JSON.stringify(literal.ranges) === '[[0,6]]',
    rangesOf(literal),
  )

  const midName = pinyin.match('项目-城市-清单', 'chengshi')
  check(
    '高亮范围是相对整个文件名的偏移（项目-城市-清单 -> [[3,5]]）',
    midName.matched && JSON.stringify(midName.ranges) === '[[3,5]]',
    rangesOf(midName),
  )

  check(
    '拼音查不出英文词（city 不命中 城市）',
    pinyin.match('城市', 'city').matched === false,
  )
  check(
    '多音字两种读音都命中（重庆 chongqing / zhongqing）',
    pinyin.match('重庆', 'chongqing').matched && pinyin.match('重庆', 'zhongqing').matched,
  )
  check(
    '多音字（银行 yinhang / yinxing）',
    pinyin.match('银行', 'yinhang').matched && pinyin.match('银行', 'yinxing').matched,
  )
  check(
    'ü 可用 u 或 v 输入（绿色 luse / lvse）',
    pinyin.match('绿色', 'luse').matched && pinyin.match('绿色', 'lvse').matched,
  )

  // --- 2. mode=name：子串 OR 拼音，不碰内容 -----------------------------
  const byPinyin = await run({ query: 'chengshi', mode: 'name' })
  const city = byPinyin.hits.find((hit) => hit.name === '城市夜景.md')
  check(
    'mode=name：chengshi 命中城市夜景.md，where=name',
    Boolean(city) && city.where === 'name' && city.type === 'file',
    byPinyin.hits.map((hit) => hit.name).join(', '),
  )
  check(
    'mode=name：命中的 ranges 正好覆盖「城市」',
    Boolean(city) && JSON.stringify(city.ranges) === '[[0,2]]' && slices(city.name, city.ranges) === '城市',
    city ? `${JSON.stringify(city.ranges)} -> ${slices(city.name, city.ranges)}` : '(缺失)',
  )
  check(
    'mode=name：chengshi 也命中名字中间的「城市」（notes-城市.txt）',
    (() => {
      const hit = byPinyin.hits.find((entry) => entry.name === 'notes-城市.txt')
      return Boolean(hit) && JSON.stringify(hit.ranges) === '[[6,8]]' && slices(hit.name, hit.ranges) === '城市'
    })(),
    byPinyin.hits.map((hit) => `${hit.name}@${JSON.stringify(hit.ranges)}`).join(', '),
  )

  const byInitials = await run({ query: 'cs', mode: 'name' })
  check(
    'mode=name：首字母 cs 命中城市夜景.md',
    hasHit(byInitials.hits, '城市夜景.md', 'name'),
    byInitials.hits.map((hit) => hit.name).join(', '),
  )

  const byMixed = await run({ query: 'csh', mode: 'name' })
  check(
    'mode=name：混拼 csh 命中城市夜景.md',
    hasHit(byMixed.hits, '城市夜景.md', 'name'),
    byMixed.hits.map((hit) => hit.name).join(', '),
  )

  const byProducePinyin = await run({ query: 'chanpin', mode: 'name' })
  check(
    'mode=name：全拼 chanpin 命中产品设计.md',
    hasHit(byProducePinyin.hits, '产品设计.md', 'name'),
    byProducePinyin.hits.map((hit) => hit.name).join(', '),
  )

  const byLiteralName = await run({ query: '产品', mode: 'name' })
  check(
    'mode=name：中文子串「产品」仍工作',
    hasHit(byLiteralName.hits, '产品设计.md', 'name'),
    byLiteralName.hits.map((hit) => hit.name).join(', '),
  )

  const byAscii = await run({ query: 'readme', mode: 'name' })
  check('mode=name：非中文子串 readme 仍工作', hasHit(byAscii.hits, 'readme.txt', 'name'))

  const nameOnly = await run({ query: '城市', mode: 'name' })
  check(
    'mode=name：不返回内容命中（readme.txt 内容有「城市」但不出现）',
    !hasHit(nameOnly.hits, 'readme.txt'),
    nameOnly.hits.map((hit) => hit.name).join(', '),
  )
  check(
    'mode=name：命中全部带 where=name',
    nameOnly.hits.length > 0 && nameOnly.hits.every((hit) => hit.where === 'name'),
  )

  // --- 3. SKIP_DIRS 不变 -------------------------------------------------
  const skipped = await run({ query: '城市', mode: 'name' })
  check(
    'SKIP_DIRS：不进入 node_modules（城市.md 不返回）',
    skipped.hits.every((hit) => !hit.path.includes('node_modules')),
    skipped.hits.map((hit) => hit.path).join(', '),
  )

  // --- 4. mode=content：按内容命中，返回片段 + 行号 ---------------------
  const byContent = await run({ query: '城市', mode: 'content' })
  const readmeHit = byContent.hits.find((hit) => hit.name === 'readme.txt')
  check(
    'mode=content：内容命中 readme.txt，where=content',
    Boolean(readmeHit) && readmeHit.where === 'content',
    byContent.hits.map((hit) => `${hit.name}:${hit.where}`).join(', '),
  )
  check(
    'mode=content：返回行号（readme.txt 第 2 行）',
    Boolean(readmeHit) && readmeHit.line === 2,
    readmeHit ? `line=${readmeHit.line}` : '(缺失)',
  )
  check(
    'mode=content：返回片段且片段含「城市」',
    Boolean(readmeHit) && typeof readmeHit.snippet === 'string' && readmeHit.snippet.includes('城市'),
    readmeHit ? JSON.stringify(readmeHit.snippet) : '(缺失)',
  )
  check(
    'mode=content：片段内高亮 ranges 指向「城市」',
    Boolean(readmeHit) &&
      Array.isArray(readmeHit.ranges) &&
      readmeHit.ranges.length === 1 &&
      readmeHit.snippet.slice(readmeHit.ranges[0][0], readmeHit.ranges[0][1]) === '城市',
    readmeHit ? JSON.stringify(readmeHit.ranges) : '(缺失)',
  )
  check(
    'mode=content：二进制文件（binary.bin，含 NUL）不被当文本命中',
    !hasHit(byContent.hits, 'binary.bin'),
    byContent.hits.map((hit) => hit.name).join(', '),
  )
  check(
    'mode=content：不按拼音搜内容（chengshi 内容模式 0 命中）',
    (await run({ query: 'chengshi', mode: 'content' })).hits.length === 0,
  )
  check(
    'mode=content：所有命中都带 where=content',
    byContent.hits.length > 0 && byContent.hits.every((hit) => hit.where === 'content'),
  )

  if (gb18030Support) {
    check(
      'mode=content：GBK 文件经解码回退仍能按「城市」命中',
      hasHit(byContent.hits, 'gbk.txt', 'content'),
      byContent.hits.map((hit) => hit.name).join(', '),
    )
  }
  check(
    'mode=content：UTF-8 BOM 文件正常命中',
    hasHit(byContent.hits, 'bom.txt', 'content'),
    byContent.hits.map((hit) => hit.name).join(', '),
  )
  check(
    'mode=content：UTF-16LE BOM 文件不被 NUL 误判成二进制',
    hasHit(byContent.hits, 'utf16.txt', 'content'),
    byContent.hits.map((hit) => hit.name).join(', '),
  )

  const cappedRead = await run({ query: '城市', mode: 'content', maxContentBytes: 8 })
  check(
    'maxContentBytes 生效：只读前 8 字节时 readme.txt 不再命中',
    !hasHit(cappedRead.hits, 'readme.txt'),
    cappedRead.hits.map((hit) => hit.name).join(', '),
  )

  // --- 5. mode=all：两者都查，结果带 where ------------------------------
  const both = await run({ query: '城市', mode: 'all' })
  check(
    'mode=all：文件名命中与内容命中同时返回',
    hasHit(both.hits, '城市夜景.md', 'name') && hasHit(both.hits, 'readme.txt', 'content'),
    both.hits.map((hit) => `${hit.name}:${hit.where}`).join(', '),
  )
  check(
    'mode=all：每个命中都带 where，且同一文件不重复出现',
    both.hits.length === new Set(both.hits.map((hit) => hit.path)).size &&
      both.hits.every((hit) => hit.where === 'name' || hit.where === 'content'),
  )

  // --- 6. 上限、取消、结束摘要保持不变 ----------------------------------
  const capped = await run({ query: 'e-', mode: 'name', maxResults: 1 })
  check(
    '结果上限：maxResults=1 时只吐 1 条并以 result-cap 结束',
    capped.hits.length === 1 && capped.done?.reason === 'result-cap' && capped.done?.total === 1,
    `hits=${capped.hits.length} reason=${capped.done?.reason}`,
  )

  const finished = await run({ query: 'chengshi', mode: 'name' })
  check(
    '正常结束：reason=complete 且 total 等于流式命中数',
    finished.done?.reason === 'complete' && finished.done?.total === finished.hits.length,
    `reason=${finished.done?.reason} total=${finished.done?.total} hits=${finished.hits.length}`,
  )

  // 取消：start 后同步 cancel，setImmediate 还没开始走树，所以一条命中也不该有。
  const cancelHits = []
  let cancelDone = null
  const cancelResult = search.start({
    id: 'verify-cancel',
    root,
    query: '城市',
    mode: 'all',
    onHit: (hit) => cancelHits.push(hit),
    onDone: (summary) => {
      cancelDone = summary
    },
  })
  const cancelled = search.cancel('verify-cancel')
  await wait(40)
  check(
    '取消：cancel 返回 true、activeCount 归零、取消后不再吐命中',
    cancelResult.ok === true && cancelled === true && search.activeCount() === 0 && cancelHits.length === 0,
    `cancelled=${cancelled} hits=${cancelHits.length} active=${search.activeCount()}`,
  )
  // 既有语义：被取消的搜索不补发 onDone（调用方以 cancel 返回值/超时为准）。
  check(
    '取消：既有的「取消后不补发 onDone」语义未变',
    cancelDone === null,
    cancelDone ? JSON.stringify(cancelDone) : 'onDone 未触发',
  )
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

const passed = results.filter((result) => result.ok).length
const failed = results.filter((result) => !result.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${passed}/${results.length} search checks passed`)
process.exit(passed === results.length ? 0 : 1)
