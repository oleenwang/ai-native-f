// 变异测试的"测试命令"：Stryker 每改一处源码就跑一次这个脚本。
//
// 它只跑**最快的那批断言**（纯 Node、无 Electron、无网络），因为变异测试
// 要跑几百次，每次多 100ms 就是几分钟。
//
// 判据：任何一条断言失败 → 进程退出码非 0 → Stryker 认定这个变异被"杀死"
// （即测试抓到了这次代码被改坏）。如果代码被改坏而这里仍然全绿，说明测试
// 对那段逻辑没有真正的覆盖。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const contentHash = require('../electron/content-hash.cjs')
const undoLog = require('../electron/undo-log.cjs')

let failures = 0
const fail = (label, detail = '') => {
  failures += 1
  console.error(`MUT-KILLED ${label}${detail ? ` -- ${detail}` : ''}`)
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-mut-'))

try {
  // ---- 内容哈希：同内容同哈希、改一字节必变、大小正确 ----
  const write = (name, content) => {
    const file = path.join(sandbox, name)
    fs.writeFileSync(file, content)
    return file
  }
  const a = write('a.bin', 'hello weave')
  const b = write('b.bin', 'hello weave')
  const c = write('c.bin', 'hello weavf')
  const empty = write('empty.bin', '')

  const ha = await contentHash.hashFile(a)
  const hb = await contentHash.hashFile(b)
  const hc = await contentHash.hashFile(c)
  const he = await contentHash.hashFile(empty)

  if (ha.ok !== true) fail('hashFile ok')
  if (typeof ha.hash !== 'string' || !/^[0-9a-f]{64}$/.test(ha.hash)) fail('hash 形状', String(ha.hash))
  if (ha.size !== 11) fail('hash size', String(ha.size))
  if (ha.hash !== hb.hash) fail('同内容必须同哈希')
  if (ha.hash === hc.hash) fail('改一字节必须改哈希')
  if (he.ok !== true || he.size !== 0) fail('空文件', JSON.stringify(he))

  // 不存在的文件 / 目录：必须结构化失败
  const missing = await contentHash.hashFile(path.join(sandbox, 'nope.txt'))
  if (missing.ok !== false) fail('缺失文件必须失败')
  const asDir = await contentHash.hashFile(sandbox)
  if (asDir.ok !== false) fail('目录必须失败')

  // 重复检测：同 size 不同内容不能误报
  const dir = path.join(sandbox, 'dups')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'x1'), 'aaaa')
  fs.writeFileSync(path.join(dir, 'x2'), 'aaaa')
  fs.writeFileSync(path.join(dir, 'y1'), 'bbbb')
  const dups = await contentHash.findDuplicates(dir)
  if (dups.ok !== true) fail('findDuplicates ok')
  if ((dups.groups ?? []).length !== 1) fail('重复组数', String((dups.groups ?? []).length))
  if ((dups.groups?.[0]?.paths ?? []).length !== 2) fail('重复路径数', String((dups.groups?.[0]?.paths ?? []).length))

  // ---- 撤销日志：记录形状、撤销一次成功、重复撤销被拒、失败不标 undone ----
  const store = path.join(sandbox, 'store')
  const work = path.join(sandbox, 'work')
  fs.mkdirSync(store, { recursive: true })
  fs.mkdirSync(work, { recursive: true })
  undoLog.configure(store)

  const from = path.join(work, 'old.txt')
  const to = path.join(work, 'new.txt')
  fs.writeFileSync(from, 'x')
  fs.renameSync(from, to)
  const record = undoLog.record(work, {
    kind: 'rename',
    before: { path: from, name: 'old.txt' },
    after: { path: to, name: 'new.txt' },
  })
  if (record.ok !== true) fail('record ok', record.error ?? '')
  if (typeof record.entry?.id !== 'string') fail('record id')
  if (record.entry?.undone !== false) fail('新记录 undone 必须 false')
  if (typeof record.entry?.folder !== 'string') fail('record 必须带 folder')

  const undoOnce = undoLog.undo(work, record.entry.id)
  if (undoOnce.ok !== true) fail('第一次撤销必须成功', undoOnce.message ?? '')
  if (!fs.existsSync(from)) fail('撤销后旧名必须回来')
  if (fs.existsSync(to)) fail('撤销后新名必须消失')

  const undoTwice = undoLog.undo(work, record.entry.id)
  if (undoTwice.ok !== false) fail('重复撤销必须被拒')

  // 删除永远不可逆（调用方写 reversible:true 也不行）
  const delRecord = undoLog.record(work, { kind: 'delete', reversible: true, before: { paths: [from] } })
  if (delRecord.entry?.reversible !== false) fail('delete 必须强制不可逆')
  const delUndo = undoLog.undo(work, delRecord.entry.id)
  if (delUndo.ok !== false) fail('delete 撤销必须失败')

  // 目标不在：失败且不标 undone
  const goneRecord = undoLog.record(work, {
    kind: 'rename',
    before: { path: path.join(work, 'gone-a'), name: 'gone-a' },
    after: { path: path.join(work, 'gone-b'), name: 'gone-b' },
  })
  const goneUndo = undoLog.undo(work, goneRecord.entry.id)
  if (goneUndo.ok !== false) fail('目标不在必须失败')
  const stillListed = undoLog.list(work, 100).find((item) => item.id === goneRecord.entry.id)
  if (stillListed?.undone !== false) fail('失败不能标成已撤销')

  // 上限：超过 MAX_ENTRIES 要丢最旧
  for (let i = 0; i < undoLog.MAX_ENTRIES + 20; i += 1) {
    undoLog.record(work, { kind: 'create' === 'create' ? 'newFolder' : 'rename', after: { path: path.join(work, `bulk-${i}`) } })
  }
  const capped = undoLog.list(work, 9999)
  if (capped.length > undoLog.MAX_ENTRIES) fail('上限没生效', String(capped.length))

  // 坏行只丢那一行，不拖垮整份历史
  const logFile = path.join(store, 'undo.log')
  fs.appendFileSync(logFile, '{ this is not json\n', 'utf8')
  const afterBadLine = undoLog.list(work, 9999)
  if (!Array.isArray(afterBadLine) || afterBadLine.length === 0) fail('坏行拖垮了整份历史')
} catch (error) {
  fail('测试命令自身抛异常', String(error?.message ?? error))
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`\n${failures} 处断言失败`)
  process.exit(1)
}
process.exit(0)
