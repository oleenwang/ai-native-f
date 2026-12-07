// task-33 验收：目录对比 + 文本差异。
//
// 纯 Node，不启动 Electron：compare.cjs 的每个入口都先过 fs-service 的 allowlist，
// 但两层都没有在 require 时碰 electron，所以这里可以直接 require 并断言行为。
// "少量 Electron" 的部分用源码静态断言覆盖（main 的 IPC 通道、preload 的暴露、
// 动作表与 App 的接线），它们不需要真的把窗口开起来。
//
//   node tools/verify-compare.mjs
//
// 覆盖：
//   1. compareDirs：same / left-only / right-only / different-size / newer-left /
//      newer-right 六种状态，且大小不同优先于 mtime；summary 计数自洽。
//   2. 边界：SKIP_DIRS 跳过、深度上限、条目上限、非目录、越界路径。
//   3. diffText：added/removed 行数、hunk 结构、LCS 最短编辑、CRLF、二进制、
//      行数上限、缺失文件、越界路径。
//   4. 接线：main / preload / fs-bridge / actions / App / 两个组件。
//
// 退出码即结论：全过 0，有失败 1。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const compare = require('../electron/compare.cjs')
const fsService = require('../electron/fs-service.cjs')
const searchService = require('../electron/search-service.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const compareSource = fs.readFileSync(path.join(weaveRoot, 'electron', 'compare.cjs'), 'utf8')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-compare-'))
// 测试只需要看临时目录：把 allowlist 收成它，越界断言才不依赖这台机器有哪些盘。
fsService.setRoots([temp])

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

function writeBinary(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.from(bytes))
}

/** 把两条路径的 mtime 固定成给定时刻，避免测试受"写入先后"影响。 */
function setMtime(file, date) {
  fs.utimesSync(file, date, date)
}

function statusOf(result, entryPath) {
  return result.entries.find((entry) => entry.path === entryPath)?.status ?? '(missing)'
}

async function testCompareDirs() {
  const left = path.join(temp, 'dirmatch', 'left')
  const right = path.join(temp, 'dirmatch', 'right')
  const base = new Date('2024-01-01T00:00:00Z')

  // same：内容、大小、mtime 全一致。
  writeFile(path.join(left, 'same.txt'), 'identical\n')
  writeFile(path.join(right, 'same.txt'), 'identical\n')
  setMtime(path.join(left, 'same.txt'), base)
  setMtime(path.join(right, 'same.txt'), base)

  // 只在一侧存在。
  writeFile(path.join(left, 'left-only.txt'), 'only left\n')
  writeFile(path.join(right, 'right-only.txt'), 'only right\n')

  // 大小不同：右侧更长，且右侧 mtime 更新——大小必须优先于 mtime。
  writeFile(path.join(left, 'size.txt'), 'abc\n')
  writeFile(path.join(right, 'size.txt'), 'abcdefgh\n')
  setMtime(path.join(left, 'size.txt'), base)
  setMtime(path.join(right, 'size.txt'), new Date(base.getTime() + 3_600_000))

  // 大小相同、左侧更新。
  writeFile(path.join(left, 'newer-left.txt'), 'AAAA\n')
  writeFile(path.join(right, 'newer-left.txt'), 'BBBB\n')
  setMtime(path.join(left, 'newer-left.txt'), new Date(base.getTime() + 3_600_000))
  setMtime(path.join(right, 'newer-left.txt'), base)

  // 大小相同、右侧更新。
  writeFile(path.join(left, 'newer-right.txt'), 'CCCC\n')
  writeFile(path.join(right, 'newer-right.txt'), 'DDDD\n')
  setMtime(path.join(left, 'newer-right.txt'), base)
  setMtime(path.join(right, 'newer-right.txt'), new Date(base.getTime() + 3_600_000))

  // 嵌套目录也要被递归到。
  writeFile(path.join(left, 'sub', 'nested.txt'), 'nested\n')
  writeFile(path.join(right, 'sub', 'nested.txt'), 'nested\n')
  setMtime(path.join(left, 'sub', 'nested.txt'), base)
  setMtime(path.join(right, 'sub', 'nested.txt'), base)

  // SKIP_DIRS（node_modules）两侧内容不同，也不该出现在结果里。
  writeFile(path.join(left, 'node_modules', 'junk.js'), 'one\n')
  writeFile(path.join(right, 'node_modules', 'junk.js'), 'totally different\n')

  const result = await compare.compareDirs(left, right)
  check('compareDirs 返回 ok 与两侧根路径', result.ok === true && result.left.path === left && result.right.path === right)

  const expected = {
    'same.txt': 'same',
    'sub/nested.txt': 'same',
    'left-only.txt': 'left-only',
    'right-only.txt': 'right-only',
    'size.txt': 'different-size',
    'newer-left.txt': 'newer-left',
    'newer-right.txt': 'newer-right',
  }
  for (const [entryPath, status] of Object.entries(expected)) {
    check(`状态判定：${entryPath} → ${status}`, statusOf(result, entryPath) === status, statusOf(result, entryPath))
  }
  check(
    '大小不同优先于 mtime（size.txt 不报 newer-right）',
    statusOf(result, 'size.txt') === 'different-size',
    statusOf(result, 'size.txt'),
  )
  check(
    'SKIP_DIRS 里的 node_modules 不参与对比',
    !result.entries.some((entry) => entry.path.includes('node_modules')),
    result.entries.map((entry) => entry.path).join(', '),
  )

  const { same, leftOnly, rightOnly, differ, total } = result.summary
  check(
    'summary 计数正确（same=2 leftOnly=1 rightOnly=1 differ=3）',
    same === 2 && leftOnly === 1 && rightOnly === 1 && differ === 3 && total === 7,
    JSON.stringify(result.summary),
  )
  check(
    'summary 自洽：各项之和等于条目数',
    same + leftOnly + rightOnly + differ === result.entries.length && result.entries.length === result.summary.total,
    `${same}+${leftOnly}+${rightOnly}+${differ}=${result.entries.length}`,
  )
  check('未截断的对比 truncated=false', result.truncated === false)

  // 条目上限：8 个文件 + maxEntries 5 → 只收 5 条，且明确标记截断原因。
  const many = path.join(temp, 'dirmany')
  const manyOther = path.join(temp, 'dirmany-other')
  for (let index = 0; index < 8; index += 1) {
    writeFile(path.join(many, `f${index}.txt`), `left ${index}\n`)
  }
  fs.mkdirSync(manyOther, { recursive: true })
  const capped = await compare.compareDirs(many, manyOther, { maxEntries: 5 })
  check(
    '条目上限生效：maxEntries=5 时条目数不超过 5 且标记 entry-cap',
    capped.ok === true && capped.entries.length <= 5 && capped.truncated === true && capped.truncatedReason === 'entry-cap',
    `entries=${capped.entries.length} reason=${capped.truncatedReason}`,
  )

  // 深度上限：14 层链，maxDepth=12 → 深于 12 层的内容不被收集，truncated=true。
  const deep = path.join(temp, 'dirdeep')
  let cursor = deep
  for (let level = 0; level < 14; level += 1) cursor = path.join(cursor, `d${level}`)
  writeFile(path.join(cursor, 'deep.txt'), 'too deep\n')
  const deepOther = path.join(temp, 'dirdeep-other')
  fs.mkdirSync(deepOther, { recursive: true })
  const cappedDepth = await compare.compareDirs(deep, deepOther, { maxDepth: 12 })
  check(
    '深度上限生效：第 13 层之后的内容被截断',
    cappedDepth.ok === true &&
      cappedDepth.truncated === true &&
      cappedDepth.truncatedReason === 'depth-cap' &&
      !cappedDepth.entries.some((entry) => entry.path.endsWith('deep.txt')),
    `reason=${cappedDepth.truncatedReason} entries=${cappedDepth.entries.length}`,
  )

  // 非目录。
  writeFile(path.join(temp, 'not-a-dir.txt'), 'file\n')
  const notDir = await compare.compareDirs(path.join(temp, 'not-a-dir.txt'), left)
  check('左侧不是目录时 ok=false', notDir.ok === false && notDir.side === 'left', notDir.error ?? '')

  // 越界路径：allowlist 已收成 temp，temp 之外的路径必须被拒。
  const outside = process.platform === 'win32' ? 'Q:\\weave-compare-denied' : '/weave-compare-denied'
  const denied = await compare.compareDirs(outside, left)
  check(
    '越界路径被 resolveSafe 拒绝（compareDirs）',
    denied.ok === false && /根目录|allowed|拒绝/.test(String(denied.error)),
    denied.error ?? '(no error)',
  )
}

async function testDiffText() {
  const left = path.join(temp, 'diff', 'left.txt')
  const right = path.join(temp, 'diff', 'right.txt')
  writeFile(left, 'alpha\nbravo\ncharlie\ndelta\n')
  writeFile(right, 'alpha\nCHARLIE\ncharlie\ndelta\necho\n')

  const result = await compare.diffText(left, right)
  check('diffText 返回 ok', result.ok === true, result.error ?? '')
  check(
    'added=2 / removed=1',
    result.stats.added === 2 && result.stats.removed === 1,
    JSON.stringify(result.stats),
  )
  check(
    'stats 恒等式：equal+removed=左行数，equal+added=右行数',
    result.stats.equal + result.stats.removed === result.stats.linesLeft &&
      result.stats.equal + result.stats.added === result.stats.linesRight,
    JSON.stringify(result.stats),
  )

  const shape = result.hunks.map((hunk) => `${hunk.type}:${hunk.lines.join('|')}`)
  const expectedShape = [
    'equal:alpha',
    'remove:bravo',
    'add:CHARLIE',
    'equal:charlie|delta',
    'add:echo',
  ]
  check(
    'hunk 结构正确（equal/remove/add 按顺序分组）',
    JSON.stringify(shape) === JSON.stringify(expectedShape),
    shape.join('  '),
  )

  const types = result.hunks.map((hunk) => hunk.type)
  const noAdjacentRepeat = types.every((type, index) => index === 0 || types[index - 1] !== type)
  check('同类 hunk 已合并，没有相邻重复块', noAdjacentRepeat, types.join(','))

  // LCS 最短性：a,b,c,d vs b,a,d,c 的 LCS 长度是 2 → added=2, removed=2。
  const trickyLeft = path.join(temp, 'diff', 'tricky-left.txt')
  const trickyRight = path.join(temp, 'diff', 'tricky-right.txt')
  writeFile(trickyLeft, 'a\nb\nc\nd\n')
  writeFile(trickyRight, 'b\na\nd\nc\n')
  const tricky = await compare.diffText(trickyLeft, trickyRight)
  check(
    'LCS 是最短编辑：交集乱序时 added=removed=2（LCS 长度 2）',
    tricky.ok === true && tricky.stats.added === 2 && tricky.stats.removed === 2,
    JSON.stringify(tricky.stats),
  )

  // 完全一致。
  const sameLeft = path.join(temp, 'diff', 'same-a.txt')
  const sameRight = path.join(temp, 'diff', 'same-b.txt')
  writeFile(sameLeft, 'one\ntwo\n')
  writeFile(sameRight, 'one\ntwo\n')
  const identical = await compare.diffText(sameLeft, sameRight)
  check(
    '内容一致：identical=true，added=removed=0，单个 equal hunk',
    identical.ok === true &&
      identical.identical === true &&
      identical.stats.added === 0 &&
      identical.stats.removed === 0 &&
      identical.hunks.length === 1 &&
      identical.hunks[0].type === 'equal',
    JSON.stringify(identical.stats),
  )

  // CRLF 与 LF 视为同一批行（否则每个 Windows 文件都会整篇标红）。
  const crlfLeft = path.join(temp, 'diff', 'crlf-left.txt')
  const crlfRight = path.join(temp, 'diff', 'crlf-right.txt')
  writeFile(crlfLeft, 'a\r\nb\r\n')
  writeFile(crlfRight, 'a\nb\n')
  const crlf = await compare.diffText(crlfLeft, crlfRight)
  check('CRLF 与 LF 归一化后视为一致', crlf.ok === true && crlf.identical === true, JSON.stringify(crlf.stats))

  // 新增行 / 删除行的极端情况：空文件 ↔ 非空文件。
  const emptyFile = path.join(temp, 'diff', 'empty.txt')
  const nonEmpty = path.join(temp, 'diff', 'non-empty.txt')
  writeFile(emptyFile, '')
  writeFile(nonEmpty, 'x\ny\n')
  const fromEmpty = await compare.diffText(emptyFile, nonEmpty)
  check(
    '空文件与两行文件：added=2 / removed=0',
    fromEmpty.ok === true && fromEmpty.stats.added === 2 && fromEmpty.stats.removed === 0,
    JSON.stringify(fromEmpty.stats),
  )

  // 二进制：前 8KB 里的 NUL 即判定 not-text。
  const binary = path.join(temp, 'diff', 'binary.bin')
  writeBinary(binary, [0x41, 0x00, 0x42, 0x43])
  const binaryResult = await compare.diffText(binary, right)
  check(
    '二进制文件返回 not-text',
    binaryResult.ok === false && binaryResult.reason === 'not-text' && binaryResult.side === 'left',
    `${binaryResult.reason} ${binaryResult.error ?? ''}`,
  )

  // 行数上限：5001 行超过 5000。
  const tooLong = path.join(temp, 'diff', 'too-long.txt')
  writeFile(tooLong, Array.from({ length: 5001 }, (_, index) => `line-${index}`).join('\n') + '\n')
  const tooLongResult = await compare.diffText(tooLong, right)
  check(
    '超过 5000 行返回 too-long',
    tooLongResult.ok === false && tooLongResult.reason === 'too-long',
    `${tooLongResult.reason} ${tooLongResult.error ?? ''}`,
  )

  // 缺失文件。
  const missingResult = await compare.diffText(path.join(temp, 'diff', 'nope.txt'), right)
  check('缺失文件返回 not-found', missingResult.ok === false && missingResult.reason === 'not-found', missingResult.reason)

  // 越界路径。
  const outside = process.platform === 'win32' ? 'Q:\\weave-compare-denied.txt' : '/weave-compare-denied.txt'
  const deniedResult = await compare.diffText(outside, right)
  check(
    '越界路径被 resolveSafe 拒绝（diffText）',
    deniedResult.ok === false && deniedResult.reason === 'not-allowed',
    deniedResult.reason,
  )
}

function testWiringAndPurity() {
  // 先剥注释：注释里提到 require('electron') 不算证据。
  const stripped = compareSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  check(
    'compare.cjs 是纯 Node（不 require electron）',
    !/require\(\s*['"]electron['"]\s*\)/.test(stripped),
  )
  check(
    'compare.cjs 导出 compareDirs / diffText',
    typeof compare.compareDirs === 'function' && typeof compare.diffText === 'function',
  )
  check(
    '深度/条目上限默认值是 12 / 5000',
    compare.DEFAULTS.maxDepth === 12 && compare.DEFAULTS.maxEntries === 5000,
    `${compare.DEFAULTS.maxDepth}/${compare.DEFAULTS.maxEntries}`,
  )
  check(
    'SKIP_DIRS 直接复用 search-service（只有一套黑名单）',
    compare.SKIP_DIRS === searchService.SKIP_DIRS,
  )

  const mainSource = fs.readFileSync(path.join(weaveRoot, 'electron', 'main.cjs'), 'utf8')
  check("main.cjs require 了 compare.cjs", /require\(['"]\.\/compare\.cjs['"]\)/.test(mainSource))
  check(
    'main.cjs 注册了 compareDirs / diffText 两个 IPC 通道',
    mainSource.includes('weave:fs:compareDirs') && mainSource.includes('weave:fs:diffText'),
  )

  const preloadSource = fs.readFileSync(path.join(weaveRoot, 'electron', 'preload.cjs'), 'utf8')
  check(
    'preload.cjs 暴露 compare.dirs / compare.diff',
    /compare\s*:\s*\{/.test(preloadSource) &&
      preloadSource.includes('weave:fs:compareDirs') &&
      preloadSource.includes('weave:fs:diffText'),
  )

  const bridgeSource = fs.readFileSync(path.join(weaveRoot, 'src', 'core', 'fs-bridge.ts'), 'utf8')
  check(
    'fs-bridge.ts 有对比类型与入口',
    bridgeSource.includes('CompareDirsResult') &&
      bridgeSource.includes('TextDiffResult') &&
      bridgeSource.includes('export async function compareDirectories') &&
      bridgeSource.includes('export async function diffTextFiles'),
  )

  /* 动作身份已经迁到单一契约（contract/operations.json → 生成的 operations.ts）。
   * 所以这里不再搜 actions.ts 的源码字面量，而是断言：
   *   1. 契约里有 pane.compare（唯一事实源）
   *   2. 生成物里有它（生成器真的跑过）
   *   3. actions.ts 仍然按契约注册（不能只在契约里写、注册表里没有） */
  const contractSource = fs.readFileSync(path.join(weaveRoot, 'contract', 'operations.json'), 'utf8')
  const generatedSource = fs.readFileSync(
    path.join(weaveRoot, 'src', 'core', 'generated', 'operations.ts'),
    'utf8',
  )
  check(
    '契约声明了 pane.compare 动作',
    /"id":\s*"pane\.compare"/.test(contractSource),
  )
  check(
    '生成的 operations.ts 里有 pane.compare（生成器跑过）',
    generatedSource.includes("'pane.compare'"),
  )
  const actionsSource = fs.readFileSync(path.join(weaveRoot, 'src', 'core', 'actions.ts'), 'utf8')
  check(
    'actions.ts 仍从契约注册动作（不是只剩契约）',
    /contract|OPERATIONS|operations/.test(actionsSource),
  )

  const appSource = fs.readFileSync(path.join(weaveRoot, 'src', 'App.tsx'), 'utf8')
  check(
    "App.tsx 接住 pane.compare 动作并打开对比面板",
    appSource.includes("case 'pane.compare'") && appSource.includes('openCompare') && appSource.includes('<ComparePanel'),
  )

  const panelPath = path.join(weaveRoot, 'src', 'components', 'ComparePanel.tsx')
  const textDiffPath = path.join(weaveRoot, 'src', 'components', 'TextDiff.tsx')
  check('ComparePanel.tsx / TextDiff.tsx 存在', fs.existsSync(panelPath) && fs.existsSync(textDiffPath))

  if (fs.existsSync(panelPath) && fs.existsSync(textDiffPath)) {
    const panelSource = fs.readFileSync(panelPath, 'utf8')
    const textDiffSource = fs.readFileSync(textDiffPath, 'utf8')
    check(
      '两个组件只用 var(--wg-*) 取色（无硬编码 hex）',
      panelSource.includes('var(--wg-') &&
        textDiffSource.includes('var(--wg-') &&
        !/#[0-9a-fA-F]{3,8}\b/.test(panelSource) &&
        !/#[0-9a-fA-F]{3,8}\b/.test(textDiffSource),
    )
    check(
      'ComparePanel 有汇总、筛选与状态颜色',
      panelSource.includes('summary') && panelSource.includes('仅看差异') && panelSource.includes('left-only'),
    )
    check(
      'TextDiff 有并排/统一两种视图与行内高亮 TODO',
      textDiffSource.includes('并排') &&
        textDiffSource.includes('统一') &&
        textDiffSource.includes('行内') &&
        /TODO/.test(textDiffSource),
    )
  }
}

try {
  await testCompareDirs()
  await testDiffText()
  testWiringAndPurity()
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
console.log(`\n${passed}/${results.length} compare checks passed`)
process.exit(passed === results.length ? 0 : 1)
