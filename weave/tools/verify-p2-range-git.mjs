// P2-2（字节范围流式）与 P2-3（Git 状态）的验收。
//
// 为什么单独一份：`verify-p2-ext.mjs` 只覆盖扩展市场那部分。Range 和 Git 是
// 两项独立功能，各自有"看起来能用其实坏了"的写法（Range 只对整份请求成功、
// Git 在没有 git 时装作干净），必须分开断言。
//
// Range 必须真跑一个 Electron：协议处理器只在主进程里存在。用 fetch 直接打
// 协议地址，看状态码和 Content-Range —— 这是浏览器实际走的同一条路径。
// Git 是纯 Node，用临时仓库测，不碰用户的真实仓库。

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const require = createRequire(import.meta.url)
const gitStatus = require('../electron/git-status.cjs')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-p2-range-git-'))

// ---------------------------------------------------------------------------
// P2-3 Git 状态（纯 Node，先测这部分：它不依赖 Electron）
// ---------------------------------------------------------------------------

/** git 不一定在 PATH 上：用 git-status 自己解析出来的那个可执行文件。 */
let gitExe = 'git'
try {
  const resolved = await gitStatus.resolveGit()
  if (resolved?.exe) gitExe = resolved.exe
} catch {
  /* 用裸 'git' 试一次，失败会被下面的 try 接住 */
}

function git(args, cwd) {
  return execFileSync(gitExe, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Weave Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Weave Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  })
}

let repoDir = null
let gitUsable = false
try {
  repoDir = path.join(sandbox, 'repo')
  fs.mkdirSync(repoDir, { recursive: true })
  git(['init', '-q', '-b', 'main'], repoDir)
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n')
  git(['add', '.'], repoDir)
  git(['commit', '-q', '-m', 'init'], repoDir)
  gitUsable = true
} catch {
  gitUsable = false
}

if (!gitUsable) {
  check('git 在这台机器上不可用 —— Git 相关断言跳过，但必须如实说明', true, '跳过')
} else {
  // 改一个已跟踪文件 + 加一个未跟踪文件
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2 changed\n')
  fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'new\n')

  const status = await gitStatus.statusFor(repoDir)
  check('Git：识别出这是仓库并读到分支名', status.isRepo === true && status.branch === 'main', `branch=${status.branch}`)
  check('Git：gitAvailable 为 true（不是"没装 git"的降级路径）', status.gitAvailable === true)

  const byName = new Map(status.entries.map((entry) => [entry.relative, entry]))
  check(
    'Git：改过的已跟踪文件标成 modified',
    byName.get('tracked.txt')?.code === 'M',
    JSON.stringify(byName.get('tracked.txt')),
  )
  check(
    'Git：未跟踪文件标成 untracked',
    byName.get('untracked.txt')?.code === '?',
    JSON.stringify(byName.get('untracked.txt')),
  )

  // 干净仓库：不能把"没有改动"说成"看不见状态"
  git(['add', '.'], repoDir)
  git(['commit', '-q', '-m', 'clean'], repoDir)
  const clean = await gitStatus.statusFor(repoDir)
  check(
    'Git：干净的仓库如实显示 0 条改动，且 isRepo 仍为 true',
    clean.isRepo === true && clean.entries.length === 0,
    `${clean.entries.length} 条`,
  )

  // 子目录：文件状态应该相对仓库根，不是相对子目录
  const sub = path.join(repoDir, 'sub')
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(sub, 'deep.txt'), 'x\n')
  const subStatus = await gitStatus.statusFor(sub)
  check(
    'Git：从子目录也能看到仓库状态（不是"不是仓库"）',
    subStatus.isRepo === true,
    `isRepo=${subStatus.isRepo} branch=${subStatus.branch}`,
  )
}

// 不是仓库的普通目录：必须明确说不是仓库，不能装作干净
const plainDir = path.join(sandbox, 'plain')
fs.mkdirSync(plainDir, { recursive: true })
fs.writeFileSync(path.join(plainDir, 'a.txt'), 'a\n')
const plain = await gitStatus.statusFor(plainDir)
check(
  'Git：普通目录如实返回 isRepo=false（不假装干净）',
  plain.isRepo === false && plain.entries.length === 0 && Boolean(plain.message),
  plain.message ?? '(没有说明)',
)

// 不存在的目录：说清楚是文件夹的问题，不是 git 的问题
const missing = await gitStatus.statusFor(path.join(sandbox, 'no-such-dir'))
check(
  'Git：目录不存在时给出可读说明，不抛异常',
  missing.ok === false && Boolean(missing.message),
  missing.message ?? '',
)

// porcelain 解析是纯函数：坏行不能拖垮整份状态
// 解析器收的是「按 \0 切好的记录数组」，不是整段字符串（这是它真实签名）。
const parsed = gitStatus.parsePorcelainZ([' M tracked.txt', '?? new.txt', ''])
const parsedEntries = parsed?.entries ?? parsed
check(
  'Git：porcelain -z 输出被正确解析（空格前缀的 M 不能丢）',
  Array.isArray(parsedEntries) && parsedEntries.length === 2,
  JSON.stringify(parsed).slice(0, 120),
)

// ---------------------------------------------------------------------------
// P2-2 Range（要真跑 Electron）
// ---------------------------------------------------------------------------

const nodeExe = process.execPath
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const userData = path.join(sandbox, 'userdata')
fs.mkdirSync(userData, { recursive: true })
const port = Number(process.env.WEAVE_ELECTRON_PORT) || 9499

// 造一个 100KB 的已知内容文件：Range 断言要逐字节核对
const payload = Buffer.alloc(100 * 1024)
for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251
const servedRoot = path.join(sandbox, 'served')
fs.mkdirSync(servedRoot, { recursive: true })
const servedFile = path.join(servedRoot, 'blob.bin')
fs.writeFileSync(servedFile, payload)

const child = spawn(electronExe, [path.join(weaveRoot, 'electron', 'main.cjs'), `--remote-debugging-port=${port}`], {
  cwd: weaveRoot,
  stdio: 'ignore',
  env: (() => {
    const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
    delete env.ELECTRON_RUN_AS_NODE
    return env
  })(),
})

function killTree() {
  try {
    execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
  } catch {
    /* 已退出 */
  }
}

async function waitForDevtools(timeoutMs = 40000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const request = http.get(`http://127.0.0.1:${port}/json/version`, { timeout: 1000 }, (response) => {
        response.resume()
        resolve(response.statusCode === 200)
      })
      request.on('error', () => resolve(false))
      request.on('timeout', () => {
        request.destroy()
        resolve(false)
      })
    })
    if (ok) return true
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

try {
  const up = await waitForDevtools()
  check('Range：Electron 起来了（没有就跑不了协议断言）', up)

  if (up) {
    const { chromium } = await import('playwright-core')
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    let page = null
    for (let attempt = 0; attempt < 50 && !page; attempt += 1) {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (candidate.url().includes('index.html')) page = candidate
        }
      }
      if (!page) await new Promise((resolve) => setTimeout(resolve, 300))
    }
    check('Range：找到应用页面', Boolean(page))

    if (page) {
      await page.waitForTimeout(2000)
      const encoded = encodeURIComponent(servedFile.replace(/\\/g, '/'))
      const url = `weave-file://local/${encoded}`

      const full = await page.evaluate(async ({ target }) => {
        const response = await fetch(target)
        const buffer = new Uint8Array(await response.arrayBuffer())
        return { status: response.status, length: buffer.length, first: buffer[0], last: buffer[buffer.length - 1] }
      }, { target: url })
      check(
        'Range：不带 Range 时返回 200 + 整份内容',
        full.status === 200 && full.length === payload.length,
        `status=${full.status} length=${full.length}`,
      )

      const ranged = await page.evaluate(async ({ target }) => {
        const response = await fetch(target, { cache: 'no-store', headers: { Range: 'bytes=0-1023' } })
        const buffer = new Uint8Array(await response.arrayBuffer())
        return {
          status: response.status,
          length: buffer.length,
          first: buffer[0],
          contentRange: response.headers.get('content-range'),
          acceptRanges: response.headers.get('accept-ranges'),
        }
      }, { target: url })
      check(
        'Range：bytes=0-1023 返回 206 且只回 1024 字节',
        ranged.status === 206 && ranged.length === 1024,
        `status=${ranged.status} length=${ranged.length}`,
      )
      check(
        'Range：Content-Range 写清起止与总长',
        String(ranged.contentRange) === `bytes 0-1023/${payload.length}`,
        String(ranged.contentRange),
      )
      check('Range：声明 Accept-Ranges: bytes（客户端才知道可以分段）', String(ranged.acceptRanges) === 'bytes', String(ranged.acceptRanges))

      // 中段读取：不能只对 0 开始的片段正确
      const middle = await page.evaluate(async ({ target }) => {
        const response = await fetch(target, { cache: 'no-store', headers: { Range: 'bytes=50000-50099' } })
        const buffer = new Uint8Array(await response.arrayBuffer())
        return { status: response.status, length: buffer.length, first: buffer[0] }
      }, { target: url })
      check(
        'Range：中段 bytes=50000-50099 也正确（第一字节对得上）',
        middle.status === 206 && middle.length === 100 && middle.first === payload[50000],
        `status=${middle.status} length=${middle.length} first=${middle.first} expect=${payload[50000]}`,
      )

      // 末尾开口：浏览器视频拖动、读容器尾部索引时都用 bytes=N-
      const openEnded = await page.evaluate(async ({ target }) => {
        const response = await fetch(target, { cache: 'no-store', headers: { Range: 'bytes=102396-' } })
        const buffer = new Uint8Array(await response.arrayBuffer())
        return { status: response.status, length: buffer.length }
      }, { target: url })
      check(
        'Range：bytes=102396- 开口区间返回剩余字节',
        openEnded.status === 206 && openEnded.length === payload.length - 102396,
        `status=${openEnded.status} length=${openEnded.length}`,
      )

      // 越界：必须 416，不是 500 也不是整份 200
      const beyond = await page.evaluate(
        async ({ target, from, to }) => {
          const response = await fetch(target, {
            cache: 'no-store',
            headers: { Range: `bytes=${from}-${to}` },
          })
          return { status: response.status, contentRange: response.headers.get('content-range') }
        },
        { target: url, from: payload.length + 10, to: payload.length + 20 },
      )
      check(
        'Range：越界区间返回 416（不是 200 整份、也不是 500）',
        beyond.status === 416,
        `status=${beyond.status} content-range=${beyond.contentRange}`,
      )

      // 协议仍然只能读 allowlist 内的路径。
      // 注意：Weave 是文件管理器，本地盘都是允许浏览的（包括系统目录），
      // 所以"越界"要挑真正被拒的种类 —— UNC 网络路径不在 allowlist 里。
      const forbidden = await page.evaluate(async () => {
        const response = await fetch(
          'weave-file://local/' + encodeURIComponent('//server/share/x'),
        )
        return { status: response.status }
      })
      check(
        'Range：协议仍然过 allowlist（UNC 路径被拒，不能借协议读任意位置）',
        forbidden.status === 403 || forbidden.status === 404,
        `status=${forbidden.status}`,
      )
    }
    await browser.close().catch(() => {})
  }
} finally {
  killTree()
  // Electron 的 userData 会在进程退出后短暂锁住目录：这里重试几轮再放弃。
  // 清理失败**不能**把验收结论带崩 —— 结论在 results 里，不看清理。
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
console.log(`\n${results.length - failed.length}/${results.length} p2 range/git checks passed`)
process.exit(failed.length ? 1 : 0)
