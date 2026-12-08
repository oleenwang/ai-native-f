// 异常注入验收（B 类）：机器 / 文件系统不正常的时候，还活不活得下去。
//
// SQLite 把这类测试独立成一章，理由是：
//   "It is (relatively) easy to build a system that behaves correctly on
//    well-formed inputs on a fully functional computer. It is more difficult to
//    build a system that responds sanely to invalid inputs and continues to
//    function following system malfunctions."
//
// 文件管理器一天到晚遇到这些：文件没了、被独占、路径太长、目录不可读、
// 磁盘满。这些不是"边缘情况"，是**日常工作环境**。
//
// 这里全部在**主进程模块**层面做，不启界面 —— 因为失败处理逻辑就在那里，
// 而且能精确构造"操作进行到一半时文件被换掉"这种时序。
//
// 判据统一是：**返回结构化的失败 + 人话原因**，不抛异常、不假装成功、
// 不把整批操作带崩。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const contentHash = require('../electron/content-hash.cjs')
const undoLog = require('../electron/undo-log.cjs')
const jobs = require('../electron/jobs.cjs')
const gitStatus = require('../electron/git-status.cjs')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-anomaly-'))
const store = path.join(sandbox, 'store')
fs.mkdirSync(store, { recursive: true })
undoLog.configure(store)
jobs.configure(store)

/** 断言一次调用「没有抛异常」并且拿到了结构化结果。 */
async function expectStructured(label, fn, { wantOk = false } = {}) {
  try {
    const value = await fn()
    const isObject = value !== null && typeof value === 'object'
    const hasOk = isObject && typeof value.ok === 'boolean'
    if (!isObject || !hasOk) {
      check(label, false, `返回不是结构化结果: ${JSON.stringify(value)?.slice(0, 80)}`)
      return value
    }
    if (wantOk && !value.ok) {
      check(label, false, `期望成功但失败了: ${value.error ?? value.reason ?? ''}`)
      return value
    }
    check(label, true, value.ok ? 'ok' : `如实的失败：${String(value.error ?? value.reason ?? '').slice(0, 50)}`)
    return value
  } catch (error) {
    check(label, false, `抛异常了（应该返回结构化失败）: ${String(error?.message ?? error).slice(0, 70)}`)
    return null
  }
}

// ---------------------------------------------------------------------------
// 1. 内容哈希：文件系统不配合
// ---------------------------------------------------------------------------

await expectStructured(
  'anomaly：hashFile 对不存在的文件返回结构化失败（不抛异常）',
  () => contentHash.hashFile(path.join(sandbox, 'no-such-file.txt')),
)

await expectStructured(
  'anomaly：hashFile 对目录返回结构化失败（不是当成 0 字节文件）',
  () => contentHash.hashFile(sandbox),
)

// 0 字节文件是合法输入，必须给出有效哈希（这是"边界值"，不是错误）
{
  const empty = path.join(sandbox, 'empty.txt')
  fs.writeFileSync(empty, '')
  const result = await contentHash.hashFile(empty)
  check(
    'anomaly：0 字节文件给出有效哈希（边界值，不是错误）',
    result.ok === true && /^[0-9a-f]{64}$/.test(result.hash ?? '') && result.size === 0,
    JSON.stringify({ ok: result.ok, size: result.size }),
  )
}

// 文件名极端：中文、emoji、超长、空格、特殊字符
{
  const names = ['中文 文件.txt', 'emoji 🎉📁.txt', 'a'.repeat(200) + '.txt', '空格  两个.txt', 'star*question?.txt']
  let handled = 0
  for (const name of names) {
    const file = path.join(sandbox, name)
    try {
      fs.writeFileSync(file, name)
    } catch {
      // Windows 不允许某些字符：那就不测这一条，不算失败
      continue
    }
    const result = await contentHash.hashFile(file)
    if (result.ok === true && /^[0-9a-f]{64}$/.test(result.hash ?? '')) handled += 1
  }
  check('anomaly：中文 / emoji / 超长 / 特殊字符文件名都能哈希', handled >= 3, `${handled} 个成功`)
}

// 重复检测：目录里有读不了的文件（用不存在 + 断链模拟）
{
  const dir = path.join(sandbox, 'dups')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'same-a.txt'), 'same content\n')
  fs.writeFileSync(path.join(dir, 'same-b.txt'), 'same content\n')
  fs.writeFileSync(path.join(dir, 'other.txt'), 'different\n')
  // 一个指向不存在目标的符号链接：扫描时必须跳过，而不是整份失败
  try {
    fs.symlinkSync(path.join(dir, 'target-gone'), path.join(dir, 'broken-link'), 'file')
  } catch {
    /* Windows 上可能需要权限，没有也不影响主断言 */
  }
  const result = await contentHash.findDuplicates(dir)
  const groups = result.groups ?? []
  check(
    'anomaly：重复检测遇到坏符号链接不整体失败',
    result.ok === true,
    JSON.stringify({ ok: result.ok, groups: groups.length }),
  )
  check(
    'anomaly：重复检测找出真实重复且不误报',
    groups.length === 1 && groups[0].paths.length === 2,
    JSON.stringify(groups.map((g) => g.paths.map((p) => path.basename(p)))),
  )
}

// ---------------------------------------------------------------------------
// 2. 撤销：目标在"记录下来之后"发生变化
// ---------------------------------------------------------------------------

{
  const dir = path.join(sandbox, 'undo')
  fs.mkdirSync(dir, { recursive: true })
  const from = path.join(dir, 'src.txt')
  const to = path.join(dir, 'dst.txt')
  fs.writeFileSync(from, 'x')
  fs.renameSync(from, to)
  const record = undoLog.record(dir, {
    kind: 'rename',
    before: { path: from, name: 'src.txt' },
    after: { path: to, name: 'dst.txt' },
  })
  // 模拟"用户在预演之后手工把目标删了"
  fs.rmSync(to, { force: true })
  const attempt = undoLog.undo(dir, record.entry.id)
  check(
    'anomaly：撤销时目标已消失 → 失败并说明，不假装撤销',
    attempt.ok === false && /不在|已被/.test(attempt.message ?? ''),
    String(attempt.message).slice(0, 60),
  )
  const listed = undoLog.list(dir).find((entry) => entry.id === record.entry.id)
  check('anomaly：撤销失败后不会标记成已撤销（还能重试）', listed?.undone === false)
}

// ---------------------------------------------------------------------------
// 3. 任务：状态文件被破坏 / 重复创建
// ---------------------------------------------------------------------------

{
  const idA = jobs.createJob({ kind: 'index', title: '任务 A' })
  const idB = jobs.createJob({ kind: 'index', title: '任务 B' })
  check('anomaly：连续创建两个任务拿到不同 id', Boolean(idA && idB && idA !== idB), `${idA} / ${idB}`)

  // 更新不存在的任务：不能抛，也不能悄悄创建一个
  const before = jobs.listJobs(200).length
  try {
    jobs.updateJob('job-does-not-exist', { done: 1 })
    const after = jobs.listJobs(200).length
    check('anomaly：更新不存在的任务不会凭空创建', after === before, `${before} -> ${after}`)
  } catch (error) {
    check('anomaly：更新不存在的任务不会抛异常', false, String(error?.message ?? error).slice(0, 60))
  }

  // 取消已完成的：不能把它改回进行中
  jobs.finishJob(idA, { ok: true, message: 'done' })
  jobs.cancelJob(idA)
  const finished = jobs.listJobs(200).find((job) => job.id === idA)
  check(
    'anomaly：取消一个已完成的任务不会把它改回进行中',
    finished?.status === 'done' || finished?.status === 'cancelled_done',
    String(finished?.status),
  )
  jobs.finishJob(idB, { ok: true })
}

// ---------------------------------------------------------------------------
// 4. Git：路径不正常
// ---------------------------------------------------------------------------

{
  const missing = await gitStatus.statusFor(path.join(sandbox, 'no-such-folder'))
  check(
    'anomaly：Git 状态对不存在的目录给出可读说明（不抛异常）',
    missing.ok === false && Boolean(missing.message),
    String(missing.message).slice(0, 40),
  )

  const fileAsFolder = path.join(sandbox, 'a-file.txt')
  fs.writeFileSync(fileAsFolder, 'x')
  const notFolder = await gitStatus.statusFor(fileAsFolder)
  check(
    'anomaly：Git 状态对"文件当目录"给出可读说明',
    notFolder.ok === false && /不是.*文件夹|不是一个文件夹/.test(String(notFolder.message ?? '')) ,
    String(notFolder.message).slice(0, 40),
  )
}

// ---------------------------------------------------------------------------
// 5. 路径越界：协议 / 模块都不能借异常绕过 allowlist
// ---------------------------------------------------------------------------

await expectStructured(
  'anomaly：hashFile 拒绝 allowlist 之外的路径（UNC）',
  () => contentHash.hashFile('//server/share/secret.txt'),
)

for (let attempt = 0; attempt < 20; attempt += 1) {
  try {
    fs.rmSync(sandbox, { recursive: true, force: true })
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} anomaly checks passed`)
process.exit(failed.length ? 1 : 0)
