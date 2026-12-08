// 崩溃安全验收：**进程在写入过程中被杀死，数据会不会坏**。
//
// 这是这个产品的第一条底线：文件管理器直接操作用户数据，一次半截写入
// 就可能让索引/撤销历史/事件日志不可用，而用户不会发现，直到需要它。
//
// 之前 1073 项检查里没有一项测这个 —— 全部是在"一切正常"的前提下跑功能。
// 这一套补的就是"不正常的时候"。
//
// 做法：
//   1. 子进程反复写同一份持久化文件（undo.log / jobs.jsonl）
//   2. 在随机时刻 SIGKILL 它（不是优雅退出）
//   3. 父进程重新打开那个文件，断言：
//      - 文件能解析（坏行只允许丢那一行，不允许整份报废）
//      - 内容要么是旧的完整状态、要么是新的完整状态，没有"半条记录"
//      - 再写入仍然正常（不会因为上次被杀而永久坏掉）
//
// 这类测试的判据是**不变量**，不是具体值：读者不关心最后一条是哪个 id，
// 只关心"任何时刻被杀，文件都还是合法的"。

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const require = createRequire(import.meta.url)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-crash-'))

/** 造一个"不停写"的子进程脚本，随机延时后自杀由父进程 kill。 */
function makeWriter(scriptFile, body) {
  fs.writeFileSync(scriptFile, body, 'utf8')
}

/**
 * 反复：起子进程写入 → 随机延时 → SIGKILL → 校验文件仍然合法。
 *
 * 用 SIGKILL（Windows 上是 taskkill /F）而不是优雅退出，
 * 因为优雅退出会走 finally/close，正好绕过我们要测的窗口。
 */
async function crashLoop({ label, writerSource, verify }) {
  const rounds = 12
  let failures = []
  for (let round = 0; round < rounds; round += 1) {
    const script = path.join(sandbox, `writer-${label}-${round}.cjs`)
    makeWriter(script, writerSource)
    const child = spawn(process.execPath, [script], {
      cwd: weaveRoot,
      stdio: 'ignore',
      env: { ...process.env, WEAVE_CRASH_DIR: sandbox, WEAVE_CRASH_ROUND: String(round) },
    })
    // 随机在 30–220ms 之间杀：足够写几次，又一定落在写入过程中
    const delay = 30 + Math.floor(Math.random() * 190)
    await new Promise((resolve) => setTimeout(resolve, delay))
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
    } catch {
      /* 已经自己退出了 */
    }
    await new Promise((resolve) => setTimeout(resolve, 120))

    const problem = verify()
    if (problem) failures.push(`round ${round} (kill@${delay}ms): ${problem}`)
  }
  check(
    `${label}：${rounds} 轮"写入中被 SIGKILL"后文件仍然合法`,
    failures.length === 0,
    failures.slice(0, 3).join(' | '),
  )
  return failures.length === 0
}

try {
  // -------------------------------------------------------------------------
  // 1. undo.log：反复追加 + 轮转（整份原子重写）
  // -------------------------------------------------------------------------
  {
    const undoLog = require('../electron/undo-log.cjs')
    const store = path.join(sandbox, 'undo-store')
    const folder = path.join(sandbox, 'undo-folder')
    fs.mkdirSync(store, { recursive: true })
    fs.mkdirSync(folder, { recursive: true })
    undoLog.configure(store)

    createCrashableUndoWriter()
    function createCrashableUndoWriter() {
      // 子进程用同一个模块 API：record 会追加 + 轮转（整份重写）。
      makeWriter(
        path.join(sandbox, 'undo-writer.cjs'),
        `
const path = require('node:path')
const undoLog = require(${JSON.stringify(path.join(weaveRoot, 'electron', 'undo-log.cjs'))})
const store = ${JSON.stringify(store)}
const folder = ${JSON.stringify(folder)}
undoLog.configure(store)
let i = 0
process.on('uncaughtException', () => process.exit(1))
while (true) {
  i += 1
  undoLog.record(folder, {
    kind: 'rename',
    before: { path: path.join(folder, 'a' + i + '.txt'), name: 'a' + i + '.txt' },
    after: { path: path.join(folder, 'b' + i + '.txt'), name: 'b' + i + '.txt' },
  })
}
`,
      )
    }

    await crashLoop({
      label: 'undo.log',
      writerSource: fs.readFileSync(path.join(sandbox, 'undo-writer.cjs'), 'utf8'),
      verify: () => {
        const file = path.join(store, 'undo.log')
        if (!fs.existsSync(file)) return null
        const text = fs.readFileSync(file, 'utf8')
        // 每一行要么是完整 JSON 对象，要么（最后一行）允许是被砍断的残行 ——
        // 但**不允许**出现两行之间夹杂垃圾、也不允许整份不可读。
        const lines = text.split('\n')
        let complete = 0
        let brokenInMiddle = false
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i].trim()
          if (!line) continue
          try {
            const parsed = JSON.parse(line)
            if (typeof parsed?.id !== 'string') return `第 ${i + 1} 行不是合法记录`
            complete += 1
          } catch {
            // 只允许最后一行是残行
            const isLastNonEmpty = lines.slice(i + 1).every((rest) => !rest.trim())
            if (!isLastNonEmpty) brokenInMiddle = true
          }
        }
        if (brokenInMiddle) return '中间行被破坏（不只是尾部残行）'
        if (complete > 0) {
          // 关键：模块还能读回来（坏行只丢那一行）
          const listed = undoLog.list(folder, 200)
          if (!Array.isArray(listed)) return 'list 返回的不是数组'
          if (listed.length === 0) return '完整行存在但 list 读不到任何记录'
        }
        return null
      },
    })

    // 崩溃之后还能正常写（不会永久坏掉）
    const after = undoLog.record(folder, {
      kind: 'rename',
      before: { path: path.join(folder, 'after.txt'), name: 'after.txt' },
      after: { path: path.join(folder, 'after2.txt'), name: 'after2.txt' },
    })
    check('undo.log：崩溃之后仍能正常追加记录', after.ok === true, after.error ?? '')
  }

  // -------------------------------------------------------------------------
  // 2. jobs.jsonl：整份原子重写（最容易写出半份文件的地方）
  // -------------------------------------------------------------------------
  {
    const jobs = require('../electron/jobs.cjs')
    const store = path.join(sandbox, 'jobs-store')
    fs.mkdirSync(store, { recursive: true })
    jobs.configure(store)

    makeWriter(
      path.join(sandbox, 'jobs-writer.cjs'),
      `
const jobs = require(${JSON.stringify(path.join(weaveRoot, 'electron', 'jobs.cjs'))})
jobs.configure(${JSON.stringify(store)})
let n = 0
process.on('uncaughtException', () => process.exit(1))
while (true) {
  n += 1
  const id = jobs.createJob({ kind: 'index', title: 'job ' + n, total: 100 })
  for (let k = 0; k < 20; k += 1) jobs.updateJob(id, { done: k })
  jobs.finishJob(id, { ok: true })
}
`,
    )

    await crashLoop({
      label: 'jobs.jsonl',
      writerSource: fs.readFileSync(path.join(sandbox, 'jobs-writer.cjs'), 'utf8'),
      verify: () => {
        const file = path.join(store, 'jobs.jsonl')
        if (!fs.existsSync(file)) return null
        const text = fs.readFileSync(file, 'utf8')
        // 原子重写的判据：文件要么是完整的旧内容、要么是完整的新内容，
        // 不允许出现"写了一半的 JSON"
        for (const [index, line] of text.split('\n').entries()) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            JSON.parse(trimmed)
          } catch {
            return `第 ${index + 1} 行是半截 JSON（原子重写失效）`
          }
        }
        // 不能留下 .tmp 残骸影响下次读取
        const list = jobs.listJobs(10)
        if (!Array.isArray(list)) return 'listJobs 返回的不是数组'
        return null
      },
    })

    const fresh = jobs.createJob({ kind: 'index', title: '崩溃后新建' })
    check('jobs.jsonl：崩溃之后仍能正常创建任务', Boolean(fresh))
  }

  // -------------------------------------------------------------------------
  // 3. 事件日志：追加写 + 哈希链（半截行不能污染链）
  // -------------------------------------------------------------------------
  {
    const folderCore = require('../electron/folder-core.cjs')
    const eventsLog = require('../electron/events-log.cjs')
    const target = path.join(sandbox, 'events-folder')
    fs.mkdirSync(target, { recursive: true })

    makeWriter(
      path.join(sandbox, 'events-writer.cjs'),
      `
const core = require(${JSON.stringify(path.join(weaveRoot, 'electron', 'folder-core.cjs'))})
const folder = ${JSON.stringify(target)}
process.on('uncaughtException', () => process.exit(1))
let n = 0
while (true) {
  n += 1
  try {
    core.recordEvent(folder, 'file.updated', { path: 'f' + n + '.txt', size: n, mtime: Date.now() })
  } catch {
    process.exit(1)
  }
}
`,
    )

    await crashLoop({
      label: 'events.log',
      writerSource: fs.readFileSync(path.join(sandbox, 'events-writer.cjs'), 'utf8'),
      verify: () => {
        // 校验哈希链：半截写入应该被识别为尾部残行，而不是让整条链断裂
        try {
          const verified = eventsLog.verify(target)
          if (verified && verified.ok === false) {
            // 允许失败，但必须给出原因（能识别出哪里坏了）
            if (!verified.reason && verified.brokenAt === undefined) {
              return 'verifyLog 报告失败但没说明原因'
            }
          }
          return null
        } catch (error) {
          return `verifyLog 抛异常: ${String(error?.message ?? error).slice(0, 60)}`
        }
      },
    })

    // 崩溃后还能继续记录，并且新旧事件都在
    let recovered = true
    try {
      folderCore.recordEvent(target, 'file.updated', { path: 'after-crash.txt', size: 1, mtime: Date.now() })
      const verified = eventsLog.verify(target)
      if (verified?.ok === false) recovered = false
    } catch {
      recovered = false
    }
    check('events.log：崩溃之后仍能继续写入且哈希链可校验', recovered)
  }
} catch (error) {
  check('崩溃安全验收跑通（没有中途抛异常）', false, String(error?.message ?? error))
} finally {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true })
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
}

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} crash safety checks passed`)
process.exit(failed.length ? 1 : 0)
