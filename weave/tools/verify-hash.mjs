// 内容标识（SHA-256）与重复检测的验收。
//
// 纯 Node：直接测 electron/content-hash.cjs，不启动 Electron。所有断言都落在
// "磁盘上的真实文件"上，不看测试内部的影子状态。
//
// 重点验四件事：
//   1. 同内容 → 同标识（不论文件名、路径、大小文件）；不同内容 → 不同标识。
//   2. 流式读取的结果和一次性读取一致（大文件不能整份进内存，但结果不能变）。
//   3. 重复检测先按 size 分桶再算哈希：真的重复能找出来，**同大小的不同内容不能
//      误报**。
//   4. 所有入口都过 fs-service 的 allowlist：越界路径被拒绝，而不是"能算就算"。
//
//   node tools/verify-hash.mjs
//
// 退出码即结论：全过 0，有失败 1。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { hashFile, findDuplicates, ALGORITHM } = require('../electron/content-hash.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const outDir = path.join(weaveRoot, 'shots')
const root = path.join(outDir, `.hash-verify-${process.pid}`)

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function write(relative, content) {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  return target
}

fs.mkdirSync(outDir, { recursive: true })
resetDir(root)

/* --------------------------------------------------------------------------
 * 1. 同内容同标识 / 不同内容不同标识
 * ------------------------------------------------------------------------ */

const text = 'Weave 内容标识测试：同一份内容应当得到同一个标识。\n'.repeat(800)
const original = write('base/original.txt', text)
const copyDifferentName = write('base/renamed-copy.txt', text)

const emptyA = write('base/empty-a.txt', '')
const emptyB = write('base/empty-b.txt', Buffer.alloc(0))

const one = await hashFile(original)
const two = await hashFile(copyDifferentName)
check(
  'hashFile 返回 ok / hash / size / algorithm',
  one.ok === true &&
    typeof one.hash === 'string' &&
    /^[a-f0-9]{64}$/.test(one.hash) &&
    one.size === Buffer.byteLength(text) &&
    one.algorithm === ALGORITHM,
  `${one.hash?.slice(0, 16)}… size=${one.size} ${one.algorithm}`,
)
check('同内容、不同文件名 → 同一标识', two.ok === true && two.hash === one.hash, `${two.hash?.slice(0, 16)}…`)

const emptyOne = await hashFile(emptyA)
const emptyTwo = await hashFile(emptyB)
check(
  '空文件的标识是 SHA-256 的空串值（不是特殊返回）',
  emptyOne.ok === true && emptyOne.hash === crypto.createHash('sha256').update('').digest('hex'),
  emptyOne.hash?.slice(0, 16),
)
check('两个空文件同标识', emptyTwo.hash === emptyOne.hash)

// 同大小的不同内容：这是"按大小直接报重复"会误报的经典输入。
const sameSizeA = write('base/same-size-a.bin', Buffer.alloc(4096, 0x11))
const sameSizeB = write('base/same-size-b.bin', Buffer.alloc(4096, 0x22))
const hashA = await hashFile(sameSizeA)
const hashB = await hashFile(sameSizeB)
check(
  '同大小、不同内容 → 不同标识（大小不是内容）',
  hashA.ok && hashB.ok && hashA.size === hashB.size && hashA.hash !== hashB.hash,
  `${hashA.size} bytes: ${hashA.hash?.slice(0, 12)} ≠ ${hashB.hash?.slice(0, 12)}`,
)

// 前缀相同、结尾不同：只看开头几个字节的实现会在这里露馅。
const longPrefix = Buffer.alloc(64 * 1024, 0x5a)
const tailA = write('base/prefix-a.bin', Buffer.concat([longPrefix, Buffer.from([1])]))
const tailB = write('base/prefix-b.bin', Buffer.concat([longPrefix, Buffer.from([2])]))
const tailHashA = await hashFile(tailA)
const tailHashB = await hashFile(tailB)
check(
  '前缀相同、末字节不同 → 不同标识（哈希覆盖整个文件）',
  tailHashA.ok && tailHashB.ok && tailHashA.hash !== tailHashB.hash,
  `${tailHashA.hash?.slice(0, 12)} ≠ ${tailHashB.hash?.slice(0, 12)}`,
)

/* --------------------------------------------------------------------------
 * 2. 大文件：流式结果必须与一次性读取一致
 * ------------------------------------------------------------------------ */

const bigBytes = crypto.randomBytes(4 * 1024 * 1024 + 123)
const bigPath = write('big/4mb.bin', bigBytes)
const big = await hashFile(bigPath)
const expectedBigHash = crypto.createHash('sha256').update(bigBytes).digest('hex')
check(
  '4MB 文件的流式哈希与一次性哈希一致',
  big.ok === true && big.hash === expectedBigHash && big.size === bigBytes.length,
  `${big.hash?.slice(0, 16)}… size=${big.size}`,
)
const bigCopy = write('big/4mb-copy.bin', bigBytes)
const bigCopyHash = await hashFile(bigCopy)
check('大文件复制一份 → 同标识', bigCopyHash.ok === true && bigCopyHash.hash === big.hash)

/* --------------------------------------------------------------------------
 * 3. 失败也是值：不是文件、不存在、越界
 * ------------------------------------------------------------------------ */

const folderAsFile = await hashFile(root)
check('对文件夹调 hashFile 返回失败，而不是抛异常', folderAsFile.ok === false && /不是普通文件/.test(folderAsFile.error ?? ''), folderAsFile.error)
const missing = await hashFile(path.join(root, 'base', 'does-not-exist.txt'))
check('不存在的文件返回失败并说明原因', missing.ok === false && typeof missing.error === 'string' && missing.error.length > 0, missing.error)

const outsideFile = await hashFile('\\\\no-such-host\\hash-share\\secret.bin')
check(
  'allowlist 之外的路径被拒绝（hashFile）',
  outsideFile.ok === false && /允许浏览|不在允许/.test(outsideFile.error ?? ''),
  outsideFile.error,
)
const outsideFolder = await findDuplicates('\\\\no-such-host\\hash-share')
check(
  'allowlist 之外的路径被拒绝（findDuplicates）',
  outsideFolder.ok === false && /允许浏览|不在允许/.test(outsideFolder.error ?? ''),
  outsideFolder.error,
)

/* --------------------------------------------------------------------------
 * 4. 重复检测：真实重复要找出，同大小不同内容不能误报
 * ------------------------------------------------------------------------ */

const scanDir = resetDir(path.join(root, 'scan'))
const dupContent = '同一份真实内容的重复文件\n'.repeat(400)
const dupA = write('scan/a.txt', dupContent)
const dupB = write('scan/b.txt', dupContent)
const dupNested = write('scan/nested/sub/c.txt', dupContent)
const sizeTwinOne = write('scan/size-twin-1.bin', Buffer.alloc(2048, 0x41))
const sizeTwinTwo = write('scan/size-twin-2.bin', Buffer.alloc(2048, 0x42))
const unique = write('scan/unique.txt', '只有这一份的内容\n')
const emptyOneFile = write('scan/empty-1.txt', '')
const emptyTwoFile = write('scan/empty-2.txt', '')
// Weave 自己的知识层目录不是用户内容，扫描时必须跳过。
const internalCopy = write('scan/.folder/internal-copy.txt', dupContent)

const scan = await findDuplicates(scanDir)
check(
  'findDuplicates 返回 ok / groups / scanned / algorithm',
  scan.ok === true && Array.isArray(scan.groups) && scan.algorithm === ALGORITHM && Number.isFinite(scan.scanned),
  `${scan.groups?.length} 组，扫描 ${scan.scanned} 个文件`,
)
check('扫到的文件数与真实普通文件数一致（跳过 .folder）', scan.scanned === 8, `scanned=${scan.scanned}`)

const dupGroup = (scan.groups ?? []).find((group) => group.paths.includes(dupA))
check('找出真实的重复组', Boolean(dupGroup) && dupGroup.paths.length === 3, dupGroup ? `${dupGroup.paths.length} 个` : '没有找到')
check(
  '重复组包含不同目录下的同一内容（按内容，不按文件名）',
  Boolean(dupGroup) && dupGroup.paths.includes(dupB) && dupGroup.paths.includes(dupNested),
  dupGroup?.paths?.map((item) => path.basename(item)).join(', '),
)
check(
  '重复组带 size 与 hash（可直接用于去重展示）',
  Boolean(dupGroup) && dupGroup.size === Buffer.byteLength(dupContent) && /^[a-f0-9]{64}$/.test(dupGroup.hash),
  `${dupGroup?.size} ${dupGroup?.hash?.slice(0, 12)}`,
)
check(
  '组内路径是绝对路径且都真实存在',
  Boolean(dupGroup) && dupGroup.paths.every((item) => path.isAbsolute(item) && fs.existsSync(item)),
)
check(
  '同大小的不同内容不会被报成重复（size 分桶后还要哈希确认）',
  !(scan.groups ?? []).some((group) => group.paths.includes(sizeTwinOne) || group.paths.includes(sizeTwinTwo)),
)
check('不同大小/不同内容的唯一文件不会进结果', !(scan.groups ?? []).some((group) => group.paths.includes(unique)))
check(
  'Weave 自己的 .folder/ 不参与重复检测',
  !(scan.groups ?? []).some((group) => group.paths.includes(internalCopy)),
)
check(
  '空文件按内容归组（它们确实是同一份内容）',
  (scan.groups ?? []).some((group) => group.size === 0 && group.paths.includes(emptyOneFile) && group.paths.includes(emptyTwoFile)),
)
check(
  'duplicateGroups / duplicateFiles / reclaimableBytes 与 groups 一致',
  scan.duplicateGroups === (scan.groups ?? []).length &&
    scan.duplicateFiles === (scan.groups ?? []).reduce((sum, group) => sum + group.paths.length, 0) &&
    scan.reclaimableBytes ===
      (scan.groups ?? []).reduce((sum, group) => sum + group.size * (group.paths.length - 1), 0),
  `${scan.duplicateGroups} 组 / ${scan.duplicateFiles} 个文件`,
)

const noDupDir = resetDir(path.join(root, 'no-dup'))
write('no-dup/one.txt', '甲')
write('no-dup/two.txt', '乙')
const noDup = await findDuplicates(noDupDir)
check('没有重复时如实返回空 groups', noDup.ok === true && noDup.groups.length === 0 && noDup.duplicateGroups === 0, JSON.stringify(noDup.groups))

const emptyDir = resetDir(path.join(root, 'empty-dir'))
const emptyScan = await findDuplicates(emptyDir)
check('空目录扫描返回 ok 与空结果', emptyScan.ok === true && emptyScan.groups.length === 0 && emptyScan.scanned === 0, `scanned=${emptyScan.scanned}`)

/* --------------------------------------------------------------------------
 * 5. 上限：扫不全时必须说扫不全
 * ------------------------------------------------------------------------ */

const capDir = resetDir(path.join(root, 'cap'))
for (let index = 0; index < 6; index += 1) write(`cap/file-${index}.txt`, '上限测试内容\n')
const capped = await findDuplicates(capDir, { maxFiles: 3 })
check(
  'maxFiles 生效，并如实标记 truncated（不假装扫完）',
  capped.ok === true && capped.truncated === true && typeof capped.truncatedReason === 'string' && capped.scanned <= 3,
  `scanned=${capped.scanned} truncated=${capped.truncated}`,
)
check(
  '截断的扫描只对已扫描文件下结论（3 个同内容文件仍能成组）',
  capped.groups.length === 1 && capped.groups[0].paths.length === 3,
  `${capped.groups.length} 组 / ${capped.groups[0]?.paths.length ?? 0} 个`,
)

/* -------------------------------------------------------------------------- */

try {
  fs.rmSync(root, { recursive: true, force: true })
} catch {
  /* 文件仍被占用时留给系统临时目录，不影响结论 */
}

const failedChecks = results.filter((item) => !item.ok)
if (failedChecks.length) {
  console.error('\nfailed checks:')
  for (const item of failedChecks) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failedChecks.length}/${results.length} hash checks passed`)
process.exit(failedChecks.length ? 1 : 0)
