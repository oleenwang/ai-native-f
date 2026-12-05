// 验证：真实 Chrome + 专属 profile + CDP 自动化，以及 clearance 复用机制
//
// 这个 spike 回答三个问题：
//   1. 能不能在专属 profile 上开 CDP（Chrome 136+ 限制）
//   2. Playwright 能不能 connectOverCDP 连上它
//   3. cookie 能不能跨浏览器重启保留（这就是 cf_clearance 复用的机制）

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const profileDir = path.join(here, '.cdp-spike-profile')

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
]

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return null
}

/** 清掉 Chrome 单例锁残留（强杀或竞态会留下）。 */
function clearSingletonLocks(dir) {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
    try {
      fs.rmSync(path.join(dir, name), { force: true })
    } catch {
      /* 无权限或不存在 */
    }
  }
}

/** 拉起 Chrome，等 DevToolsActivePort 出现，返回端口与 ws 路径。 */
async function launchChrome(exe, dir, attempts = 3) {
  fs.mkdirSync(dir, { recursive: true })
  const portFile = path.join(dir, 'DevToolsActivePort')

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    clearSingletonLocks(dir)
    fs.rmSync(portFile, { force: true })

    const child = spawn(
      exe,
      [
        `--user-data-dir=${dir}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate',
        '--window-size=1280,900',
      ],
      { detached: false, stdio: ['ignore', 'ignore', 'pipe'] },
    )

    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })

    for (let i = 0; i < 80; i += 1) {
      if (fs.existsSync(portFile)) {
        const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n')
        if (port) return { child, port: Number(port), wsPath }
      }
      // 进程提前退出：说明被单例锁或策略挡住了
      if (child.exitCode !== null) break
      await new Promise((r) => setTimeout(r, 250))
    }

    try {
      child.kill()
    } catch {
      /* 已退出 */
    }
    if (attempt < attempts) {
      console.log(`  [retry ${attempt}] 端口未生成${stderr ? `：${stderr.slice(0, 160)}` : ''}`)
      await new Promise((r) => setTimeout(r, 2500))
    } else {
      throw new Error(
        `DevToolsActivePort 未生成${stderr ? `：${stderr.slice(0, 300)}` : '（企业策略可能禁用了远程调试）'}`,
      )
    }
  }
  throw new Error('unreachable')
}

/** 优雅关闭 Chrome，确保 cookie/state 落盘。 */
async function shutdown(browser, child) {
  try {
    const session = await browser.newBrowserCDPSession()
    await session.send('Browser.close')
  } catch {
    /* 已经断开 */
  }
  // 等进程真正退出；超时才强杀
  for (let i = 0; i < 40; i += 1) {
    if (child.exitCode !== null || child.killed) break
    await new Promise((r) => setTimeout(r, 250))
  }
  try {
    child.kill()
  } catch {
    /* 已退出 */
  }
  await new Promise((r) => setTimeout(r, 2000))
}

async function main() {
  const exe = findChrome()
  check('找到真实 Chrome/Edge 二进制', Boolean(exe), exe ?? '未找到')
  if (!exe) process.exit(1)

  // 干净 profile，模拟首次使用
  fs.rmSync(profileDir, { recursive: true, force: true })

  console.log('\n--- 第一次启动（干净 profile）---')
  let { child, port, wsPath } = await launchChrome(exe, profileDir)
  check('专属 profile 上成功开启 CDP', Number.isFinite(port) && port > 0, `port=${port}`)
  check('DevToolsActivePort 含 ws 路径', typeof wsPath === 'string' && wsPath.startsWith('/devtools'), wsPath)

  let browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  check('Playwright connectOverCDP 连接成功', true, browser.version())

  const context = browser.contexts()[0]
  const page = await context.newPage()
  await page.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 30000 })
  check('能导航并读到页面', (await page.title()).length > 0, await page.title())

  // 写入一个 cookie，模拟 cf_clearance 落库
  await context.addCookies([
    {
      name: 'cf_clearance',
      value: 'spike-test-value',
      domain: '.example.com',
      path: '/',
      expires: Math.floor(Date.now() / 1000) + 86400,
      httpOnly: true,
      secure: true,
      sameSite: 'None',
    },
  ])
  const written = (await context.cookies('https://example.com')).find((c) => c.name === 'cf_clearance')
  check('cookie 写入成功', Boolean(written), written?.value ?? '未写入')

  // 优雅关闭：强杀会让 Chrome 来不及把 cookie 刷到磁盘。
  // clearance 复用完全依赖这一步，所以必须走 Browser.close。
  await shutdown(browser, child)

  // ---- 第二次启动：复用同一个 profile ----
  console.log('\n--- 第二次启动（复用同一 profile）---')
  ;({ child, port, wsPath } = await launchChrome(exe, profileDir))
  check('重启后 CDP 端口重新分配', Number.isFinite(port), `port=${port}（与上次不同说明 port=0 生效）`)

  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context2 = browser.contexts()[0]
  const cookies = await context2.cookies('https://example.com')
  const survived = cookies.find((c) => c.name === 'cf_clearance')

  // 这就是 clearance 复用的全部机制
  check(
    'cookie 跨浏览器重启保留（= clearance 复用机制）',
    Boolean(survived) && survived.value === 'spike-test-value',
    survived ? survived.value : '丢失',
  )

  const page2 = await context2.newPage()
  await page2.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 30000 })
  check('复用 profile 后仍能正常导航', (await page2.title()).length > 0, await page2.title())

  await shutdown(browser, child)

  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} spike 检查通过`)
  console.log(`\nprofile 目录：${profileDir}`)
  console.log('（保留这个目录就是"永不清空"，清空等于 clearance 全丢）')
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error(`SPIKE FAILED: ${error.message}`)
  process.exit(1)
})
