// M3 知识层脊柱验收：只跑纯 Node，不启动 Electron。
//
// 这脚本存在的意义：如果哈希链、tombstone、投影重建只在 Electron 进程里成立，
// 那它就只是"某个应用的功能"，不是"文件夹自己的能力"。所以这里用临时目录从零
// 建库，把正常、篡改、重建、删除四种状态各跑一遍；失败必须精确到 seq，而不是
// 只报一个 ok/not ok。
//
//   node tools/verify-folder-core.mjs
//
// 退出码即结论：全过 0，有失败 1。

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const eventsLog = require('../electron/events-log.cjs')
const folderCore = require('../electron/folder-core.cjs')

const ZERO = '0'.repeat(64)
const results = []

function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-folder-core-'))
const folder = path.join(temp, 'vault')
fs.mkdirSync(folder, { recursive: true })

const metaFile = (name) => path.join(folder, '.folder', name)
const rawLines = () => fs.readFileSync(metaFile('events.log'), 'utf8').split('\n').filter((line) => line.trim())
const writeRawLines = (lines) => fs.writeFileSync(metaFile('events.log'), lines.join('\n') + '\n', 'utf8')

// 5 条事件覆盖增/改/移/删：删的是移动后的路径，顺便验证身份是否跟着 move 走。
const seed = [
  ['file.created', { path: 'docs/a.md', size: 100, mtime: '2026-12-01T00:00:00.000Z' }],
  ['file.created', { path: 'docs/b.md', size: 200, mtime: '2026-12-01T00:00:00.000Z' }],
  ['file.updated', { path: 'docs/a.md', size: 140, mtime: '2026-12-02T00:00:00.000Z' }],
  ['file.moved', { from: 'docs/b.md', to: 'docs/c.md' }],
  ['file.deleted', { path: 'docs/c.md' }],
]

try {
  // --- 建库 --------------------------------------------------------------
  folderCore.initFolder(folder)
  const members = ['events.log', 'schema_version', 'identity.pub', 'projection.json']
  const missing = members.filter((name) => !fs.existsSync(metaFile(name)))
  check(
    'initFolder 建出 .folder/ 的四个成员',
    missing.length === 0,
    missing.length ? `缺 ${missing.join(', ')}` : members.join(' / '),
  )

  const schemaText = fs.readFileSync(metaFile('schema_version'), 'utf8').trim()
  check('schema_version 为当前版本 1', schemaText === '1', `读到 ${JSON.stringify(schemaText)}`)

  const identity = fs.readFileSync(metaFile('identity.pub'), 'utf8')
  check(
    'identity.pub 是显式占位，不冒充可用公钥',
    identity.includes('占位') && !identity.includes('BEGIN'),
    identity.split('\n')[0],
  )

  // --- 追加 5 条 ---------------------------------------------------------
  const appended = seed.map(([type, payload]) => folderCore.recordEvent(folder, type, payload))
  check(
    '追加 5 条事件后 seq 连续 1..5',
    appended.every((event, index) => event.seq === index + 1),
    appended.map((event) => event.seq).join(','),
  )

  const report = eventsLog.verify(folder)
  check(
    'verify 通过：count=5 / headSeq=5 / Merkle 根为 64 hex',
    report.ok && report.count === 5 && report.headSeq === 5 && /^[0-9a-f]{64}$/.test(report.merkleRoot),
    `ok=${report.ok} count=${report.count} headSeq=${report.headSeq} root=${report.merkleRoot.slice(0, 16)}…`,
  )

  const first = JSON.parse(rawLines()[0])
  check('首条事件的 prevHash 是 64 个 0', first.prevHash === ZERO, `${first.prevHash.slice(0, 16)}…`)

  const hashMatches = appended.every(
    (event) =>
      crypto.createHash('sha256').update(JSON.stringify(event.payload), 'utf8').digest('hex') ===
      event.payloadHash,
  )
  check('每条 payloadHash = sha256(JSON.stringify(payload))', hashMatches)

  const linkMatches = appended
    .slice(1)
    .every((event, index) => event.prevHash === eventsLog.chainHashOf(appended[index]))
  check('prevHash 逐条等于上一条事件的链接哈希', linkMatches)

  const head = eventsLog.head(folder)
  check(
    'head() 指向日志尾（seq=5）',
    head.seq === 5 && head.hash === eventsLog.chainHashOf(appended[4]),
    `seq=${head.seq}`,
  )

  // --- 投影 --------------------------------------------------------------
  const projection = folderCore.rebuildProjection(folder)
  const counts = projection.counts
  check(
    '投影计数正确（created 2 / updated 1 / moved 1 / deleted 1 / live 1）',
    counts.created === 2 &&
      counts.updated === 1 &&
      counts.moved === 1 &&
      counts.deleted === 1 &&
      counts.total === 5 &&
      counts.live === 1,
    JSON.stringify(counts),
  )

  const movedEntry = projection.files.find((entry) => entry.path === 'docs/c.md')
  check(
    'move 保身份：c.md 的 id 仍是 b.md 创建时的 seq 2',
    movedEntry?.id === 2 && movedEntry?.moves === 1,
    `id=${movedEntry?.id} moves=${movedEntry?.moves}`,
  )

  const bytesA = fs.readFileSync(metaFile('projection.json'), 'utf8')
  folderCore.rebuildProjection(folder)
  const bytesB = fs.readFileSync(metaFile('projection.json'), 'utf8')
  check(
    '投影重建两次逐字节一致（可重建才叫投影）',
    bytesA === bytesB,
    `${Buffer.byteLength(bytesA)} bytes`,
  )

  // --- tombstone 与检索侧过滤 --------------------------------------------
  const live = folderCore.listFiles(folder)
  check(
    '检索侧过滤 tombstone（默认只剩 a.md）',
    live.length === 1 && live[0].path === 'docs/a.md',
    live.map((entry) => entry.path).join(',') || '(空)',
  )

  const withDeleted = folderCore.listFiles(folder, { includeDeleted: true })
  check(
    'includeDeleted 时 c.md 仍在，且标记 deleted=true',
    withDeleted.some((entry) => entry.path === 'docs/c.md' && entry.deleted === true),
    withDeleted.map((entry) => `${entry.path}:${entry.deleted}`).join(','),
  )

  const hidden = folderCore.searchFiles(folder, 'docs/c')
  check('搜索默认不返回已删除文件', hidden.length === 0, `命中 ${hidden.length}`)

  const recovered = folderCore.searchFiles(folder, 'docs/c', { includeDeleted: true })
  check('搜索可按 includeDeleted 找回 tombstone', recovered.length === 1, `命中 ${recovered.length}`)

  const rawText = fs.readFileSync(metaFile('events.log'), 'utf8')
  check(
    '删除不物理移除历史：b.md / c.md 的原文路径仍在事件日志里',
    rawText.includes('docs/b.md') && rawText.includes('docs/c.md') && rawLines().length === 5,
    `日志仍 ${rawLines().length} 条`,
  )

  const state = folderCore.folderState(folder)
  check(
    'folderState 与 verify 同源（同 headSeq / merkleRoot / 总数）',
    state.schemaVersion === 1 &&
      state.headSeq === report.headSeq &&
      state.merkleRoot === report.merkleRoot &&
      state.counts.total === 5,
    `headSeq=${state.headSeq} total=${state.counts.total}`,
  )

  // --- 篡改一：改 seq 3 的 payload（内容级篡改）--------------------------
  const original = rawLines()
  const tampered = original.slice()
  const third = JSON.parse(tampered[2])
  third.payload = { ...third.payload, size: 999 }
  tampered[2] = JSON.stringify(third)
  writeRawLines(tampered)

  const payloadBreak = eventsLog.verify(folder)
  check(
    '篡改 seq 3 的 payload：verify 失败且定位 brokenAt=3（payloadHash）',
    payloadBreak.ok === false && payloadBreak.brokenAt === 3 && payloadBreak.reason === 'payloadHash',
    `ok=${payloadBreak.ok} brokenAt=${payloadBreak.brokenAt} reason=${payloadBreak.reason}`,
  )

  let rebuildThrew = null
  try {
    folderCore.rebuildProjection(folder)
  } catch (error) {
    rebuildThrew = error
  }
  check(
    '链断时拒绝重建投影（不把篡改洗成一份干净投影）',
    rebuildThrew?.brokenAt === 3,
    rebuildThrew ? `brokenAt=${rebuildThrew.brokenAt}` : '未抛错',
  )
  writeRawLines(original)

  // --- 篡改二：只改 seq 2 的 at（元数据级篡改，payload 不动）-------------
  // 纯哈希链无法分辨是"前一条被改"还是"本条被改"，只能指出 2→3 之间的链接断裂。
  // 这是链的固有精度，不是实现缺陷；payloadHash 那一层才负责内容级定位。
  const metaTampered = original.slice()
  const second = JSON.parse(metaTampered[1])
  second.at = '2020-01-01T00:00:00.000Z'
  metaTampered[1] = JSON.stringify(second)
  writeRawLines(metaTampered)

  const linkBreak = eventsLog.verify(folder)
  check(
    '只改 seq 2 的 at：链在 2→3 处断裂，brokenAt=3（prevHash）',
    linkBreak.ok === false && linkBreak.brokenAt === 3 && linkBreak.reason === 'prevHash',
    `brokenAt=${linkBreak.brokenAt} reason=${linkBreak.reason}`,
  )
  writeRawLines(original)

  // --- 篡改三：第 4 行不是 JSON -----------------------------------------
  const corrupt = original.slice()
  corrupt[3] = '{oops'
  writeRawLines(corrupt)

  const parseBreak = eventsLog.verify(folder)
  check(
    '第 4 行不是合法 JSON：brokenAt=4（unparsable）',
    parseBreak.ok === false && parseBreak.brokenAt === 4 && parseBreak.reason === 'unparsable',
    `brokenAt=${parseBreak.brokenAt} reason=${parseBreak.reason}`,
  )

  let readThrew = null
  try {
    eventsLog.read(folder)
  } catch (error) {
    readThrew = error
  }
  check(
    'read() 遇到坏行抛错而不是静默跳过',
    readThrew?.brokenAt === 4,
    readThrew ? readThrew.message.slice(0, 48) : '未抛错',
  )
  writeRawLines(original)

  const restored = eventsLog.verify(folder)
  check('恢复日志后 verify 重新通过', restored.ok === true && restored.count === 5, `count=${restored.count}`)

  // --- 已知缺口：尾部截断 -------------------------------------------------
  // 哈希链只能证明"现有内容未被改"，证明不了"没有少一条"。要发现截断，必须把
  // headSeq/merkleRoot 记到日志之外（签名快照）。这里如实把缺口标成已知行为。
  writeRawLines(original.slice(0, 4))
  const truncated = eventsLog.verify(folder)
  check(
    '尾部截断在链内仍自洽（已知缺口：需外部签名锚点，本次未做）',
    truncated.ok === true && truncated.count === 4,
    `count=${truncated.count}`,
  )
  writeRawLines(original)

  // --- init 幂等 ---------------------------------------------------------
  const reInit = folderCore.initFolder(folder)
  check(
    '重复 init 不覆盖 schema_version、不丢事件',
    reInit.schemaVersion === 1 && reInit.created === false && rawLines().length === 5,
    `created=${reInit.created} events=${rawLines().length}`,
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
console.log(`\n${passed}/${results.length} folder-core checks passed`)
process.exit(passed === results.length ? 0 : 1)
