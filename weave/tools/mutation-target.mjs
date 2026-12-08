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

  // =========================================================================
  // 以下是按 Stryker 报告"存活变异最多的行"补的断言。
  // 每一条都对应一个真实的失效模式，不是为了让变异器闭嘴。
  // =========================================================================

  // ---- content-hash：哈希结果的每一个字段都要对 ----
  {
    const file = write('fields.bin', 'abcdef')
    const result = await contentHash.hashFile(file)
    // 行 100：finish({ok, hash, size, algorithm, path}) —— 少一个字段就是契约破坏
    if (result.ok !== true) fail('hash 结果 ok')
    if (result.algorithm !== 'sha256') fail('hash algorithm 必须是 sha256', String(result.algorithm))
    if (result.size !== 6) fail('hash size 必须等于字节数', String(result.size))
    if (path.resolve(result.path ?? '') .toLowerCase() !== path.resolve(file).toLowerCase()) fail('hash path 必须是输入路径', String(result.path))
    // 已知向量：sha256("abcdef")
    const expected = 'bef57ec7f53a6d40beb640a780a639c83bc29ac8a9816f1fc6c5c6dcd93c4721'
    if (result.hash !== expected) fail('hash 值与已知向量不一致', String(result.hash))
  }

  // ---- content-hash：findDuplicates 的边界 ----
  {
    // 行 151：传文件而不是目录 → 必须失败且说"不是文件夹"
    const asFile = await contentHash.findDuplicates(a)
    if (asFile.ok !== false) fail('findDuplicates 传文件必须失败')
    if (!/不是文件夹/.test(String(asFile.error ?? ''))) fail('findDuplicates 传文件的错误文案', String(asFile.error))

    // 行 143：maxFiles 夹取（0 / 负数 / 超过上限都不应该抛）
    for (const maxFiles of [0, -5, 1, 200001, NaN]) {
      try {
        const clamped = await contentHash.findDuplicates(dir, { maxFiles })
        if (typeof clamped?.ok !== 'boolean') fail(`maxFiles=${maxFiles} 返回非结构化`)
      } catch (error) {
        fail(`maxFiles=${maxFiles} 抛异常`, String(error?.message ?? error))
      }
    }

    // 行 197：文件数超过上限 → truncated 且给出原因
    const many = path.join(sandbox, 'many')
    fs.mkdirSync(many, { recursive: true })
    for (let i = 0; i < 6; i += 1) fs.writeFileSync(path.join(many, `f${i}.txt`), `unique-${i}`)
    const limited = await contentHash.findDuplicates(many, { maxFiles: 3 })
    if (limited.ok !== true) fail('截断查询本身应成功')
    if (limited.truncated !== true) fail('maxFiles 截断后 truncated 必须为 true', String(limited.truncated))
    if (!String(limited.truncatedReason ?? '').includes('上限')) fail('截断原因必须说清楚', String(limited.truncatedReason))
    if ((limited.scanned ?? 0) > 3) fail('截断后扫描数不应超过上限', String(limited.scanned))

    // 行 184：目录深度超限 → truncated + 原因
    const deep = path.join(sandbox, 'deep')
    let cursor = deep
    fs.mkdirSync(cursor, { recursive: true })
    for (let i = 0; i < 5; i += 1) {
      cursor = path.join(cursor, `d${i}`)
      fs.mkdirSync(cursor, { recursive: true })
    }
    fs.writeFileSync(path.join(cursor, 'deep.txt'), 'deep')
    const shallow = await contentHash.findDuplicates(deep, { maxDepth: 1 })
    if (shallow.ok !== true) fail('深度截断查询应成功')
    if (shallow.truncated !== true) fail('maxDepth 截断后 truncated 必须为 true', String(shallow.truncated))
    if (!String(shallow.truncatedReason ?? '').includes('深度')) fail('深度截断原因必须说清楚', String(shallow.truncatedReason))

    // 行 191：符号链接不是"一份内容"，必须跳过而不是跟随
    const linkHost = path.join(sandbox, 'links')
    fs.mkdirSync(linkHost, { recursive: true })
    fs.writeFileSync(path.join(linkHost, 'real.txt'), 'real')
    try {
      fs.symlinkSync(path.join(linkHost, 'real.txt'), path.join(linkHost, 'alias.txt'), 'file')
      const linked = await contentHash.findDuplicates(linkHost)
      if (linked.ok !== true) fail('符号链接查询应成功')
      // 同一个文件既是 real 又是 alias，不能算成"两份重复内容"
      if ((linked.groups ?? []).length !== 0) {
        fail('符号链接不能被当成重复文件', JSON.stringify((linked.groups ?? []).map((g) => g.paths.map((x) => path.basename(x)))))
      }
    } catch {
      /* Windows 上建符号链接可能要权限，跳过这条 */
    }
  }

  // ---- content-hash：重复组的排序规则（行 273..282） ----
  {
    const sortHost = path.join(sandbox, 'sorted')
    fs.mkdirSync(sortHost, { recursive: true })
    // 大文件重复 2 份 = 浪费 size*1；小文件重复 3 份 = 浪费 size*2
    const bigContent = 'B'.repeat(100)
    fs.writeFileSync(path.join(sortHost, 'big1'), bigContent)
    fs.writeFileSync(path.join(sortHost, 'big2'), bigContent)
    const smallContent = 's'
    fs.writeFileSync(path.join(sortHost, 's1'), smallContent)
    fs.writeFileSync(path.join(sortHost, 's2'), smallContent)
    fs.writeFileSync(path.join(sortHost, 's3'), smallContent)

    const sorted = await contentHash.findDuplicates(sortHost)
    if (sorted.ok !== true) fail('排序查询应成功')
    const groups = sorted.groups ?? []
    if (groups.length !== 2) fail('应该有两组重复', String(groups.length))
    if (groups.length === 2) {
      const waste = groups.map((g) => g.size * (g.paths.length - 1))
      // 浪费多的在前
      if (waste[0] < waste[1]) fail('重复组必须按浪费空间降序', JSON.stringify(waste))
      // 组内路径必须稳定排序（可复现）
      for (const group of groups) {
        const copy = group.paths.slice().sort((x, y) => x.localeCompare(y))
        if (JSON.stringify(copy) !== JSON.stringify(group.paths)) fail('组内路径必须稳定排序', JSON.stringify(group.paths))
      }
      // reclaimable 必须等于各组浪费之和
      const expectedReclaim = groups.reduce((total, g) => total + g.size * (g.paths.length - 1), 0)
      if (sorted.reclaimableBytes !== expectedReclaim) fail('reclaimableBytes 计算错', `${sorted.reclaimableBytes} vs ${expectedReclaim}`)
      const expectedFiles = groups.reduce((total, g) => total + g.paths.length, 0)
      if (sorted.duplicateFiles !== expectedFiles) fail('duplicateFiles 计算错', `${sorted.duplicateFiles} vs ${expectedFiles}`)
    }
  }

  // ---- undo-log：记录字段的每一个都必须对（行 168 是存活最多的一处） ----
  {
    const work2 = path.join(sandbox, 'work2')
    fs.mkdirSync(work2, { recursive: true })
    const created = undoLog.record(work2, {
      kind: 'newFolder',
      at: '2024-01-02T03:04:05.000Z',
      before: { parent: work2 },
      after: { path: path.join(work2, 'x'), name: 'x' },
    })
    const entry = created.entry ?? {}
    if (!/^u-/.test(entry.id ?? '')) fail('记录 id 必须以 u- 开头', String(entry.id))
    if (entry.at !== '2024-01-02T03:04:05.000Z') fail('显式 at 必须原样规范化', String(entry.at))
    if (entry.kind !== 'newFolder') fail('kind 必须回写', String(entry.kind))
    if (entry.reversible !== true) fail('newFolder 可逆', String(entry.reversible))
    if (entry.undone !== false) fail('新记录 undone=false')
    if (JSON.stringify(entry.before) !== JSON.stringify({ parent: work2 })) fail('before 必须原样保存', JSON.stringify(entry.before))
    if (entry.after?.name !== 'x') fail('after 必须原样保存', JSON.stringify(entry.after))
    if (path.resolve(entry.folder ?? '').toLowerCase() !== path.resolve(work2).toLowerCase()) fail('folder 必须回写', String(entry.folder))

    // 非法 at 必须落回当前时间（而不是写进一个非法字符串）
    const badAt = undoLog.record(work2, { kind: 'newFolder', at: 'not-a-date', after: { path: work2 } })
    if (Number.isNaN(Date.parse(String(badAt.entry?.at)))) fail('非法 at 必须落回当前时间', String(badAt.entry?.at))

    // 未知 kind 必须被拒
    const badKind = undoLog.record(work2, { kind: 'teleport' })
    if (badKind.ok !== false) fail('未知 kind 必须拒绝')
    if (!/未知的操作类型/.test(String(badKind.error ?? ''))) fail('未知 kind 的错误文案', String(badKind.error))

    // 空记录必须被拒
    if (undoLog.record(work2, null).ok !== false) fail('空记录必须拒绝')
  }

  // ---- undo-log：读回时的清洗规则（行 100 附近） ----
  {
    const store2 = path.join(sandbox, 'store2')
    const work3 = path.join(sandbox, 'work3')
    fs.mkdirSync(store2, { recursive: true })
    fs.mkdirSync(work3, { recursive: true })
    undoLog.configure(store2)
    const logFile = path.join(store2, 'undo.log')
    fs.writeFileSync(
      logFile,
      [
        JSON.stringify({ id: 'keep-1', at: new Date().toISOString(), kind: 'rename', reversible: true, undone: false }),
        JSON.stringify({ at: new Date().toISOString(), kind: 'rename' }),                    // 缺 id → 丢
        JSON.stringify({ id: 'bad-kind', at: new Date().toISOString(), kind: 'teleport' }),  // 未知 kind → 丢
        'null',                                                                             // 非对象 → 丢
        JSON.stringify({ id: 'del-1', kind: 'delete' }),                                    // delete 必须强制不可逆
        JSON.stringify({ id: 'keep-2', kind: 'move', reversible: false, undone: true }),
      ].join('\n') + '\n',
      'utf8',
    )
    const listed = undoLog.list(work3, 100)
    if (!Array.isArray(listed)) fail('list 必须返回数组')
    const byId = new Map(listed.map((item) => [item.id, item]))
    if (byId.has(undefined)) fail('缺 id 的行必须被丢弃')
    if (byId.has('bad-kind')) fail('未知 kind 的行必须被丢弃')
    if (!byId.has('keep-1')) fail('合法记录必须保留')
    if (byId.get('del-1')?.reversible !== false) fail('delete 读回也必须强制不可逆', String(byId.get('del-1')?.reversible))
    if (byId.get('keep-2')?.reversible !== false) fail('reversible:false 读回必须保持')
    if (byId.get('keep-2')?.undone !== true) fail('undone:true 读回必须保持')
    // 顺序必须是新的在前
    if (listed[0]?.id !== 'keep-2') fail('list 必须新的在前', String(listed[0]?.id))
    undoLog.configure(store)
  }

  // ---- undo-log：上限边界（行 125 附近） ----
  {
    const store3 = path.join(sandbox, 'store3')
    const work4 = path.join(sandbox, 'work4')
    fs.mkdirSync(store3, { recursive: true })
    fs.mkdirSync(work4, { recursive: true })
    undoLog.configure(store3)
    // 恰好等于上限：不能再丢
    for (let i = 0; i < undoLog.MAX_ENTRIES; i += 1) {
      undoLog.record(work4, { kind: 'newFolder', after: { path: path.join(work4, `e-${i}`) } })
    }
    if (undoLog.list(work4, 9999).length !== undoLog.MAX_ENTRIES) {
      fail('恰好 MAX 条时不应丢弃', String(undoLog.list(work4, 9999).length))
    }
    // 超一条：丢最旧
    const oldestBefore = undoLog.list(work4, 9999).at(-1)?.id
    undoLog.record(work4, { kind: 'newFolder', after: { path: path.join(work4, 'overflow') } })
    const afterOverflow = undoLog.list(work4, 9999)
    if (afterOverflow.length !== undoLog.MAX_ENTRIES) fail('超一条后必须仍是 MAX 条', String(afterOverflow.length))
    if (afterOverflow.some((item) => item.id === oldestBefore)) fail('溢出必须丢掉最旧的一条')
    // 物理文件行数也要被修剪
    const lines = fs.readFileSync(path.join(store3, 'undo.log'), 'utf8').split('\n').filter((line) => line.trim())
    if (lines.length > undoLog.MAX_ENTRIES) fail('物理文件也必须修剪到上限', String(lines.length))
    undoLog.configure(store)
  }

  // ---- undo-log：undo() 的各类拒绝路径（行 230/242/243/268） ----
  {
    const store4 = path.join(sandbox, 'store4')
    const work5 = path.join(sandbox, 'work5')
    fs.mkdirSync(store4, { recursive: true })
    fs.mkdirSync(work5, { recursive: true })
    undoLog.configure(store4)

    // 不存在的 id
    const missingId = undoLog.undo(work5, 'u-does-not-exist')
    if (missingId.ok !== false) fail('未知 id 的撤销必须失败')
    if (!/没有找到/.test(String(missingId.message ?? ''))) fail('未知 id 的错误文案', String(missingId.message))

    // 已撤销：重复撤销必须被拒，且消息说明原因
    const r1 = undoLog.record(work5, { kind: 'newFolder', after: { path: path.join(work5, 'emptydir') } })
    fs.mkdirSync(path.join(work5, 'emptydir'), { recursive: true })
    const okUndo = undoLog.undo(work5, r1.entry.id)
    if (okUndo.ok !== true) fail('空目录的 newFolder 撤销应成功', String(okUndo.message))
    if (okUndo.kind !== 'newFolder') fail('撤销结果必须回带 kind', String(okUndo.kind))
    const twiceUndo = undoLog.undo(work5, r1.entry.id)
    if (twiceUndo.ok !== false) fail('重复撤销必须失败')
    if (!/已经撤销过了/.test(String(twiceUndo.message ?? ''))) fail('重复撤销的文案', String(twiceUndo.message))

    // 新建目录里已有内容 → 拒绝删除，且不标记 undone
    const r2 = undoLog.record(work5, { kind: 'newFolder', after: { path: path.join(work5, 'nonempty') } })
    fs.mkdirSync(path.join(work5, 'nonempty'), { recursive: true })
    fs.writeFileSync(path.join(work5, 'nonempty', 'inside.txt'), 'x')
    const notEmptyUndo = undoLog.undo(work5, r2.entry.id)
    if (notEmptyUndo.ok !== false) fail('非空目录的 newFolder 撤销必须失败')
    if (!/已经有/.test(String(notEmptyUndo.message ?? ''))) fail('非空目录的文案', String(notEmptyUndo.message))
    if (!fs.existsSync(path.join(work5, 'nonempty'))) fail('失败时不能删掉非空目录')
    if (undoLog.list(work5, 100).find((item) => item.id === r2.entry.id)?.undone !== false) {
      fail('失败的撤销不能标成已撤销')
    }

    // 原位置被占 → 拒绝覆盖
    const from2 = path.join(work5, 'came-from.txt')
    const to2 = path.join(work5, 'came-to.txt')
    fs.writeFileSync(from2, 'original')
    fs.renameSync(from2, to2)
    const r3 = undoLog.record(work5, { kind: 'rename', before: { path: from2, name: 'came-from.txt' }, after: { path: to2, name: 'came-to.txt' } })
    fs.writeFileSync(from2, 'intruder')
    const occupied = undoLog.undo(work5, r3.entry.id)
    if (occupied.ok !== false) fail('原位置被占必须拒绝')
    if (fs.readFileSync(from2, 'utf8') !== 'intruder') fail('拒绝时不能覆盖占用者')
    if (!fs.existsSync(to2)) fail('拒绝时不能移动源文件')

    // delete 一律不可撤销
    const r4 = undoLog.record(work5, { kind: 'delete', before: { paths: [to2] } })
    const delUndo2 = undoLog.undo(work5, r4.entry.id)
    if (delUndo2.ok !== false) fail('delete 撤销必须失败')
    if (!/回收站/.test(String(delUndo2.message ?? ''))) fail('delete 撤销文案要指引去回收站', String(delUndo2.message))

    undoLog.configure(store)
  }

  // =========================================================================
  // 第二轮：覆盖所有用户可见文案 + 每个分支的失败路径。
  // Stryker 报告显示，存活最多的是**错误文案的字符串变异** ——
  // 我只断言了"失败"，没断言"说的是什么"。但用户看到的就是那句话。
  // =========================================================================

  // ---- content-hash：hashFile 的拒绝路径与字段 ----
  {
    // L71 / L81：越界路径、非普通文件，文案必须准确
    const outside = await contentHash.hashFile('//server/share/x')
    if (outside.ok !== false) fail('越界路径必须失败')
    if (!/允许浏览/.test(String(outside.error ?? ''))) fail('越界路径的文案', String(outside.error))

    const asDir2 = await contentHash.hashFile(sandbox)
    if (!/不是普通文件/.test(String(asDir2.error ?? ''))) fail('目录的文案必须是「不是普通文件」', String(asDir2.error))

    // L100：algorithm 字段必须来自常量，且是 sha256
    if (contentHash.ALGORITHM !== 'sha256') fail('ALGORITHM 常量必须是 sha256', String(contentHash.ALGORITHM))
    const hashed = await contentHash.hashFile(write('alg.bin', 'x'))
    if (hashed.algorithm !== contentHash.ALGORITHM) fail('结果 algorithm 必须来自常量', String(hashed.algorithm))
  }

  // ---- content-hash：findDuplicates 的拒绝路径与夹取 ----
  {
    const outsideDir = await contentHash.findDuplicates('//server/share/x')
    if (outsideDir.ok !== false) fail('findDuplicates 越界路径必须失败')
    if (!/允许浏览/.test(String(outsideDir.error ?? ''))) fail('findDuplicates 越界文案', String(outsideDir.error))

    const missingDir = await contentHash.findDuplicates(path.join(sandbox, 'definitely-missing'))
    if (missingDir.ok !== false) fail('findDuplicates 不存在的目录必须失败')
    if (!missingDir.error) fail('findDuplicates 不存在的目录必须给原因')

    // L153：maxFiles 夹到 [1, 200000]。maxFiles=0 会被夹成 1，所以最多扫 1 个文件
    const oneHost = path.join(sandbox, 'onehost')
    fs.mkdirSync(oneHost, { recursive: true })
    for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(oneHost, `p${i}`), `content-${i}`)
    const clampedLow = await contentHash.findDuplicates(oneHost, { maxFiles: 0 })
    if (clampedLow.ok !== true) fail('maxFiles=0 应被夹取而不是失败')
    if ((clampedLow.scanned ?? 0) > 1) fail('maxFiles=0 必须被夹到 1', String(clampedLow.scanned))

    // L154：maxDepth=0 表示只看当前层，子目录里的文件不计
    const depthHost = path.join(sandbox, 'depthhost')
    fs.mkdirSync(path.join(depthHost, 'inner'), { recursive: true })
    fs.writeFileSync(path.join(depthHost, 'top.txt'), 'top')
    fs.writeFileSync(path.join(depthHost, 'inner', 'deep.txt'), 'deep')
    const depth0 = await contentHash.findDuplicates(depthHost, { maxDepth: 0 })
    if (depth0.ok !== true) fail('maxDepth=0 应成功')
    if (depth0.truncated !== true) fail('maxDepth=0 遇到子目录必须标记截断', String(depth0.truncated))
  }

  // ---- content-hash：分组键必须用哈希结果里的 size（L262） ----
  {
    const keyHost = path.join(sandbox, 'keyhost')
    fs.mkdirSync(keyHost, { recursive: true })
    const same = 'same-content'
    fs.writeFileSync(path.join(keyHost, 'k1'), same)
    fs.writeFileSync(path.join(keyHost, 'k2'), same)
    const keyed = await contentHash.findDuplicates(keyHost)
    const groups = keyed.groups ?? []
    if (groups.length !== 1) fail('应有一组重复')
    if (groups[0]?.size !== Buffer.byteLength(same)) fail('组 size 必须是实际字节数', String(groups[0]?.size))
    if (groups[0]?.hash?.length !== 64) fail('组 hash 必须是 64 位', String(groups[0]?.hash))
  }

  // ---- undo-log：所有用户可见文案逐条断言 ----
  {
    const store5 = path.join(sandbox, 'store5')
    const work6 = path.join(sandbox, 'work6')
    fs.mkdirSync(store5, { recursive: true })
    fs.mkdirSync(work6, { recursive: true })
    undoLog.configure(store5)

    // deleteHint：一条路径 / 多条路径 / 没有路径
    const single = undoLog.record(work6, { kind: 'delete', before: { paths: [path.join(work6, 'one.txt')] } })
    const singleHint = undoLog.undo(work6, single.entry.id)
    if (!/删除不可撤销：one\.txt已移到系统回收站/.test(String(singleHint.message ?? ''))) {
      fail('delete 单条文案', String(singleHint.message))
    }

    const manyPaths = [1, 2, 3].map((n) => path.join(work6, `f${n}.txt`))
    const multi = undoLog.record(work6, { kind: 'delete', before: { paths: manyPaths } })
    const multiHint = undoLog.undo(work6, multi.entry.id)
    if (!/删除不可撤销：f1\.txt 等 3 项已移到系统回收站，请到回收站还原/.test(String(multiHint.message ?? ''))) {
      fail('delete 多条文案', String(multiHint.message))
    }

    const noPaths = undoLog.record(work6, { kind: 'delete', before: { paths: [] } })
    const noPathsHint = undoLog.undo(work6, noPaths.entry.id)
    if (!/删除不可撤销：文件已移到系统回收站/.test(String(noPathsHint.message ?? ''))) {
      fail('delete 无路径文案', String(noPathsHint.message))
    }

    // move：成功 / 目标不在 / 原位置被占 三句话
    const mFrom = path.join(work6, 'mv-from.txt')
    const mTo = path.join(work6, 'mv-to.txt')
    fs.writeFileSync(mFrom, 'mv')
    fs.renameSync(mFrom, mTo)
    const mRec = undoLog.record(work6, { kind: 'move', before: { from: mFrom }, after: { to: mTo } })
    const mOk = undoLog.undo(work6, mRec.entry.id)
    if (!/已把「mv-to\.txt」移回/.test(String(mOk.message ?? ''))) fail('move 成功文案', String(mOk.message))

    const mMissingRec = undoLog.record(work6, { kind: 'move', before: { from: path.join(work6, 'a') }, after: { to: path.join(work6, 'gone-target') } })
    const mMissing = undoLog.undo(work6, mMissingRec.entry.id)
    if (!/文件已不在 .*gone-target.*可能已被移动或删除/.test(String(mMissing.message ?? ''))) {
      fail('move 目标不在文案', String(mMissing.message))
    }

    const mBusyFrom = path.join(work6, 'busy-from.txt')
    const mBusyTo = path.join(work6, 'busy-to.txt')
    fs.writeFileSync(mBusyFrom, 'x')
    fs.renameSync(mBusyFrom, mBusyTo)
    const mBusyRec = undoLog.record(work6, { kind: 'move', before: { from: mBusyFrom }, after: { to: mBusyTo } })
    fs.writeFileSync(mBusyFrom, 'occupied')
    const mBusy = undoLog.undo(work6, mBusyRec.entry.id)
    if (!/原位置 .*busy-from\.txt 已被占用，先处理同名项再撤销/.test(String(mBusy.message ?? ''))) {
      fail('move 被占文案', String(mBusy.message))
    }

    // rename：成功 / 目标不在 / 旧名被占
    const rFrom = path.join(work6, 'rn-old.txt')
    const rTo = path.join(work6, 'rn-new.txt')
    fs.writeFileSync(rFrom, 'x')
    fs.renameSync(rFrom, rTo)
    const rRec = undoLog.record(work6, { kind: 'rename', before: { path: rFrom }, after: { path: rTo } })
    const rOk = undoLog.undo(work6, rRec.entry.id)
    if (!/已把「rn-new\.txt」改回「rn-old\.txt」/.test(String(rOk.message ?? ''))) fail('rename 成功文案', String(rOk.message))

    const rMissingRec = undoLog.record(work6, { kind: 'rename', before: { path: path.join(work6, 'gone-a') }, after: { path: path.join(work6, 'gone-b') } })
    const rMissing = undoLog.undo(work6, rMissingRec.entry.id)
    if (!/文件已不在 .*gone-b.*可能已被移动或删除/.test(String(rMissing.message ?? ''))) {
      fail('rename 目标不在文案', String(rMissing.message))
    }

    const rBusyFrom = path.join(work6, 'busy-old.txt')
    const rBusyTo = path.join(work6, 'busy-new.txt')
    fs.writeFileSync(rBusyFrom, 'x')
    fs.renameSync(rBusyFrom, rBusyTo)
    const rBusyRec = undoLog.record(work6, { kind: 'rename', before: { path: rBusyFrom }, after: { path: rBusyTo } })
    fs.writeFileSync(rBusyFrom, 'occupied')
    const rBusy = undoLog.undo(work6, rBusyRec.entry.id)
    if (!/旧名字 busy-old\.txt 已被占用，先处理同名项再撤销/.test(String(rBusy.message ?? ''))) {
      fail('rename 旧名被占文案', String(rBusy.message))
    }

    // newFolder：成功 / 已不存在（幂等）/ 非空拒绝
    const nfPath = path.join(work6, 'nf')
    fs.mkdirSync(nfPath, { recursive: true })
    const nfRec = undoLog.record(work6, { kind: 'newFolder', after: { path: nfPath } })
    const nfOk = undoLog.undo(work6, nfRec.entry.id)
    if (!/已删除新建的文件夹「nf」/.test(String(nfOk.message ?? ''))) fail('newFolder 成功文案', String(nfOk.message))

    const idemRec = undoLog.record(work6, { kind: 'newFolder', after: { path: path.join(work6, 'never-existed') } })
    const idem = undoLog.undo(work6, idemRec.entry.id)
    if (!/文件夹已不存在，记录标记为已撤销/.test(String(idem.message ?? ''))) fail('newFolder 幂等文案', String(idem.message))

    // 记录的 resolveRecordPath 缺字段时，必须说清是哪个字段
    const emptyMove = undoLog.record(work6, { kind: 'move', before: {}, after: { to: mTo } })
    const emptyMoveUndo = undoLog.undo(work6, emptyMove.entry.id)
    if (!/移动前的位置为空/.test(String(emptyMoveUndo.message ?? ''))) fail('move 缺字段文案', String(emptyMoveUndo.message))

    const emptyRename = undoLog.record(work6, { kind: 'rename', before: {}, after: { path: rTo } })
    const emptyRenameUndo = undoLog.undo(work6, emptyRename.entry.id)
    if (!/改名前的位置为空/.test(String(emptyRenameUndo.message ?? ''))) fail('rename 缺字段文案', String(emptyRenameUndo.message))

    const emptyNewFolder = undoLog.record(work6, { kind: 'newFolder', after: {} })
    const emptyNewFolderUndo = undoLog.undo(work6, emptyNewFolder.entry.id)
    if (!/新建的文件夹为空/.test(String(emptyNewFolderUndo.message ?? ''))) fail('newFolder 缺字段文案', String(emptyNewFolderUndo.message))

    // list 的 limit 夹取（L213）
    undoLog.record(work6, { kind: 'newFolder', after: { path: path.join(work6, 'lim') } })
    if (undoLog.list(work6, 0).length !== 1) fail('limit=0 必须夹到 1', String(undoLog.list(work6, 0).length))
    if (undoLog.list(work6, -5).length !== 1) fail('limit 负数必须夹到 1', String(undoLog.list(work6, -5).length))
    if (undoLog.list(work6, 999999).length > undoLog.MAX_ENTRIES) fail('limit 超上限必须夹到 MAX')
    if (undoLog.list(work6, NaN).length < 1) fail('limit=NaN 必须用默认值')

    // 写盘失败时：必须返回 ok:false 且带回已经构造好的 entry（不能假装成功）
    const brokenStore = path.join(sandbox, 'broken-store')
    fs.writeFileSync(brokenStore, 'i am a file, not a directory')
    undoLog.configure(brokenStore)
    const failedWrite = undoLog.record(work6, { kind: 'newFolder', after: { path: path.join(work6, 'willfail') } })
    if (failedWrite.ok !== false) fail('写盘失败必须返回 ok:false')
    if (!failedWrite.error) fail('写盘失败必须带原因')
    if (!failedWrite.entry || typeof failedWrite.entry.id !== 'string') fail('写盘失败时仍应带回已构造的 entry')
    undoLog.configure(store)
  }

  // =========================================================================
  // 第三轮：针对 Stryker 报告里"看起来该被杀掉但还活着"的具体变异。
  // 每一条都对应一个真实可观察的差异，不是为了让数字好看。
  // =========================================================================

  // ---- maxFiles 边界：截断时 scanned 必须恰好停在 maxFiles ----
  {
    const host = path.join(sandbox, 'edge-max')
    fs.mkdirSync(host, { recursive: true })
    for (let i = 0; i < 8; i += 1) fs.writeFileSync(path.join(host, `m${i}.txt`), `m-${i}`)
    for (const limit of [1, 3, 5]) {
      const result = await contentHash.findDuplicates(host, { maxFiles: limit })
      if (result.ok !== true) fail(`maxFiles=${limit} 应成功`)
      // `>=` 与 `>` 的差别就在这里：恰好等于上限时必须停，不能多扫一个
      if (result.scanned !== limit) fail(`maxFiles=${limit} 时 scanned 必须恰好等于上限`, String(result.scanned))
      if (result.truncated !== true) fail(`maxFiles=${limit} 应标记截断`)
    }
  }

  // ---- 分桶只看"同 size 才可能是重复"：unique size 的文件不该被哈希 ----
  {
    const host = path.join(sandbox, 'bucket')
    fs.mkdirSync(host, { recursive: true })
    // 两份同 size 同内容 + 一份独一无二的 size
    fs.writeFileSync(path.join(host, 'dup-a'), 'AAAA')
    fs.writeFileSync(path.join(host, 'dup-b'), 'AAAA')
    fs.writeFileSync(path.join(host, 'unique'), 'quite-different-length')
    const result = await contentHash.findDuplicates(host)
    if (result.ok !== true) fail('分桶查询应成功')
    // `bucket.length > 1` 变异成 `>= 1` 时，unique 也会被哈希 → hashed 变 3
    if (result.hashed !== 2) fail('只有同 size 的文件才该被哈希（避免对全目录做全字节哈希）', String(result.hashed))
    if ((result.groups ?? []).length !== 1) fail('应只有一组重复', String((result.groups ?? []).length))
  }

  // ---- 排序的"平手"分支：waste 相同、size 不同；waste 与 size 都相同 ----
  {
    const host = path.join(sandbox, 'tie')
    fs.mkdirSync(host, { recursive: true })
    // 组 A：size 10 ×2 份 → waste 10
    const a = 'A'.repeat(10)
    fs.writeFileSync(path.join(host, 'a1'), a)
    fs.writeFileSync(path.join(host, 'a2'), a)
    // 组 B：size 5 ×3 份 → waste 10（和 A 平手）
    const b = 'B'.repeat(5)
    fs.writeFileSync(path.join(host, 'b1'), b)
    fs.writeFileSync(path.join(host, 'b2'), b)
    fs.writeFileSync(path.join(host, 'b3'), b)
    const result = await contentHash.findDuplicates(host)
    const groups = result.groups ?? []
    if (groups.length !== 2) fail('平手用例应有两组', String(groups.length))
    if (groups.length === 2) {
      // waste 打平 → 必须按 size 降序（10 在前、5 在后）
      if (groups[0].size !== 10) fail('waste 平手时必须按 size 降序', JSON.stringify(groups.map((g) => [g.size, g.paths.length])))
    }
  }

  // ---- undo-log：未知 kind 的错误文案必须回显 kind ----
  {
    const store6 = path.join(sandbox, 'store6')
    fs.mkdirSync(store6, { recursive: true })
    undoLog.configure(store6)
    const unknown = undoLog.record(sandbox, { kind: 'teleport' })
    if (String(unknown.error) !== '未知的操作类型：teleport') {
      fail('未知 kind 必须原样回显', String(unknown.error))
    }
    const emptyKind = undoLog.record(sandbox, {})
    if (String(emptyKind.error) !== '未知的操作类型：空') {
      fail('缺 kind 时必须说「空」', String(emptyKind.error))
    }
  }

  // ---- undo-log：读回时对"形状奇怪但合法 JSON"的行要逐类判断 ----
  {
    const store7 = path.join(sandbox, 'store7')
    fs.mkdirSync(store7, { recursive: true })
    undoLog.configure(store7)
    const work7 = path.join(sandbox, 'work7')
    fs.mkdirSync(work7, { recursive: true })
    fs.writeFileSync(
      path.join(store7, 'undo.log'),
      [
        '123',                                                                            // 数字 → 丢
        '[]',                                                                             // 数组 → 丢（没有 id）
        JSON.stringify({ id: 42, kind: 'rename' }),                                       // id 非字符串 → 丢
        JSON.stringify({ id: 'num-kind', kind: 7 }),                                      // kind 非字符串 → 丢
        JSON.stringify({ id: 'ok-1', kind: 'rename', reversible: true, undone: false }),  // 保留
      ].join('\n') + '\n',
      'utf8',
    )
    const listed = undoLog.list(work7, 100)
    const ids = listed.map((item) => item.id)
    if (ids.includes(undefined)) fail('无效行不得进入结果')
    if (ids.includes('42')) fail('id 非字符串的行必须丢')
    if (ids.includes('num-kind')) fail('kind 非字符串的行必须丢')
    if (!ids.includes('ok-1')) fail('合法行必须保留')
  }

  // ---- undo-log：before/after 非对象时必须落成空对象（而不是原样存进去） ----
  {
    const store8 = path.join(sandbox, 'store8')
    fs.mkdirSync(store8, { recursive: true })
    undoLog.configure(store8)
    const odd = undoLog.record(sandbox, { kind: 'newFolder', before: 'a string', after: 42 })
    if (JSON.stringify(odd.entry?.before) !== '{}') fail('before 非对象必须落成 {}', JSON.stringify(odd.entry?.before))
    if (JSON.stringify(odd.entry?.after) !== '{}') fail('after 非对象必须落成 {}', JSON.stringify(odd.entry?.after))
  }

  // ---- undo-log：delete 记录的 before 完全没有 paths 时，提示不能说崩 ----
  {
    const store9 = path.join(sandbox, 'store9')
    fs.mkdirSync(store9, { recursive: true })
    undoLog.configure(store9)
    const bare = undoLog.record(sandbox, { kind: 'delete', before: {} })
    const hint = undoLog.undo(sandbox, bare.entry.id)
    if (hint.ok !== false) fail('delete 必须不可撤销')
    if (!/删除不可撤销：文件已移到系统回收站/.test(String(hint.message ?? ''))) {
      fail('delete 没有 paths 时仍要给出完整提示', String(hint.message))
    }
  }

  // ---- undo-log：configure 的入参校验 ----
  {
    let threw = false
    try {
      undoLog.configure('')
    } catch {
      threw = true
    }
    if (!threw) fail('configure("") 必须抛（否则日志会写到一个莫名其妙的位置）')
    undoLog.configure(store)
  }

  // =========================================================================
  // 第四轮：把剩下的"参数校验 / 缺省分支"全部覆盖。
  // 这些是防御性代码 —— 不测它们，删掉也不会有人发现，直到某个调用方
  // 传了个空值进来。
  // =========================================================================

  // ---- undo-log：configure / resolveFolder / resolveRecordPath 的入参校验 ----
  {
    // configure 的三种空输入都必须抛（否则日志会写到一个莫名其妙的位置）
    for (const bad of ['', '   ', undefined, null]) {
      let threw = false
      try {
        undoLog.configure(bad)
      } catch {
        threw = true
      }
      if (!threw) fail(`configure(${JSON.stringify(bad)}) 必须抛`)
    }
    undoLog.configure(store)

    // record 的 folder 为空 → 明确说"文件夹路径不能为空"
    const emptyFolder = undoLog.record('', { kind: 'newFolder' })
    if (emptyFolder.ok !== false) fail('record 空 folder 必须失败')
    if (String(emptyFolder.error) !== '文件夹路径不能为空') fail('空 folder 的文案', String(emptyFolder.error))

    const nullFolder = undoLog.record(null, { kind: 'newFolder' })
    if (nullFolder.ok !== false) fail('record null folder 必须失败')

    // record 的 folder 越界 → 文案必须同时给原因和原文
    const outsideFolder = undoLog.record('//server/share/x', { kind: 'newFolder' })
    if (outsideFolder.ok !== false) fail('record 越界 folder 必须失败')
    if (!/允许浏览/.test(String(outsideFolder.error ?? ''))) fail('越界 folder 的文案', String(outsideFolder.error))
    if (!String(outsideFolder.error).includes('//server/share/x')) fail('越界 folder 的文案必须带上原始路径', String(outsideFolder.error))

    // undo 记录里的路径越界 → 撤销必须失败并说明（resolveRecordPath）
    const store10 = path.join(sandbox, 'store10')
    fs.mkdirSync(store10, { recursive: true })
    undoLog.configure(store10)
    const badPathRec = undoLog.record(sandbox, {
      kind: 'move',
      before: { from: '//server/share/secret' },
      after: { to: '//server/share/secret2' },
    })
    const badPathUndo = undoLog.undo(sandbox, badPathRec.entry.id)
    if (badPathUndo.ok !== false) fail('越界路径的撤销必须失败')
    if (!/允许浏览/.test(String(badPathUndo.message ?? ''))) fail('越界路径撤销的文案', String(badPathUndo.message))
    undoLog.configure(store)
  }

  // ---- undo-log：全新 store 的 list 必须是空数组（不是 null/抛异常）----
  {
    const freshStore = path.join(sandbox, 'fresh-store')
    fs.mkdirSync(freshStore, { recursive: true })
    undoLog.configure(freshStore)
    const empty = undoLog.list(sandbox, 10)
    if (!Array.isArray(empty)) fail('全新 store 的 list 必须是数组', String(empty))
    if (empty.length !== 0) fail('全新 store 的 list 必须为空', String(empty.length))
    undoLog.configure(store)
  }

  // ---- undo-log：created 路径变成"文件"时，newFolder 撤销必须拒绝 ----
  {
    const store11 = path.join(sandbox, 'store11')
    const work11 = path.join(sandbox, 'work11')
    fs.mkdirSync(store11, { recursive: true })
    fs.mkdirSync(work11, { recursive: true })
    undoLog.configure(store11)
    const target = path.join(work11, 'was-a-folder')
    const rec = undoLog.record(work11, { kind: 'newFolder', after: { path: target } })
    // 用户后来把这个名字换成了一个文件
    fs.writeFileSync(target, 'now a file')
    const result = undoLog.undo(work11, rec.entry.id)
    if (result.ok !== false) fail('目标变成文件时 newFolder 撤销必须失败')
    if (!/已经不是文件夹/.test(String(result.message ?? ''))) fail('"已经不是文件夹"的文案', String(result.message))
    if (!fs.existsSync(target)) fail('拒绝时不能删掉那个文件')
    undoLog.configure(store)
  }

  // ---- undo-log：读回时 null / 空字符串行也要被安全跳过 ----
  {
    const store12 = path.join(sandbox, 'store12')
    const work12 = path.join(sandbox, 'work12')
    fs.mkdirSync(store12, { recursive: true })
    fs.mkdirSync(work12, { recursive: true })
    undoLog.configure(store12)
    fs.writeFileSync(
      path.join(store12, 'undo.log'),
      ['null', '""', 'true', 'false', JSON.stringify({ id: 'good', kind: 'newFolder' })].join('\n') + '\n',
      'utf8',
    )
    const listed = undoLog.list(work12, 100)
    const ids = listed.map((item) => item.id)
    if (ids.length !== 1 || ids[0] !== 'good') fail('null / 字符串 / 布尔行都必须被跳过', JSON.stringify(ids))
    undoLog.configure(store)
  }

  // ---- content-hash：排序平手分支要能区分"稳定"与"反了" ----
  {
    const host = path.join(sandbox, 'tie2')
    fs.mkdirSync(host, { recursive: true })
    // 三组，waste 全部等于 10，size 分别 10 / 5 / 2
    const mk = (name, content, copies) => {
      for (let i = 0; i < copies; i += 1) fs.writeFileSync(path.join(host, `${name}${i}`), content)
    }
    mk('big', 'A'.repeat(10), 2)   // waste 10
    mk('mid', 'B'.repeat(5), 3)    // waste 10
    mk('small', 'C'.repeat(2), 6)  // waste 10
    const result = await contentHash.findDuplicates(host)
    const groups = result.groups ?? []
    if (groups.length !== 3) fail('平手用例应有 3 组', String(groups.length))
    if (groups.length === 3) {
      const sizes = groups.map((group) => group.size)
      // waste 全平手 → 必须严格按 size 降序
      if (sizes[0] !== 10 || sizes[1] !== 5 || sizes[2] !== 2) {
        fail('waste 平手时必须按 size 降序', JSON.stringify(sizes))
      }
    }
  }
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
