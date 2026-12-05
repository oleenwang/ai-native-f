// 测 Edge 能否替代 Chrome：同 Chromium 内核、同 CDP、Windows 自带。
// 这决定了"用户没装 Chrome"时的兜底方案。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const profileDir = path.join(here, '.edge-profile')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
]

const CHALLENGE_RE =
  /just a moment|attention required|checking your browser|verify you are human|请稍候|验证|turnstile|one quick check|cf-browser-verification|challenge-platform/i

function findEdge() {
  return EDGE_CANDIDATES.find((p) => fs.existsSync(p))
}

function clearLocks(dir) {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
    try {
      fs.rmSync(path.join(dir, name), { force: true })
    } catch {
      /* ignore */
    }
  }
}

async function launch(exe) {
  fs.mkdirSync(profileDir, { recursive: true })
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  clearLocks(profileDir)
  fs.rmSync(portFile, { force: true })

  const child = spawn(
    exe,
    [
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1440,960',
    ],
    { stdio: 'ignore' },
  )

  for (let i = 0; i < 100; i += 1) {
    if (fs.existsSync(portFile)) {
      const [port] = fs.readFileSync(portFile, 'utf8').trim().split('\n')
      if (port) return { child, port: Number(port) }
    }
    if (child.exitCode !== null) break
    await sleep(250)
  }
  throw new Error('Edge 未生成 DevToolsActivePort')
}

async function main() {
  const exe = findEdge()
  console.log(`Edge 路径: ${exe ?? '未找到'}`)
  if (!exe) process.exit(1)

  const { child, port } = await launch(exe)
  console.log(`调试端口: ${port}`)

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  console.log(`已连接: ${browser.version()}\n`)

  const context = browser.contexts()[0]
  const page = await context.newPage()
  await page.bringToFront().catch(() => {})

  for (const url of ['https://www.gsmarena.com/', 'https://www.lazada.sg/']) {
    console.log(`=== ${url} ===`)
    try {
      const started = Date.now()
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await sleep(4000)
      const info = await page.evaluate((pattern) => {
        const text = document.body ? document.body.innerText : ''
        const html = document.documentElement ? document.documentElement.outerHTML : ''
        return {
          title: document.title,
          textLength: text.length,
          challenge: new RegExp(pattern, 'i').test(document.title + ' ' + text.slice(0, 1200) + ' ' + html.slice(0, 4000)),
          nodes: document.querySelectorAll('*').length,
          head: text.replace(/\s+/g, ' ').slice(0, 100),
        }
      }, CHALLENGE_RE.source)
      console.log(`HTTP       ${response ? response.status() : '—'}`)
      console.log(`耗时       ${Date.now() - started} ms`)
      console.log(`标题       ${info.title}`)
      console.log(`正文       ${info.textLength} 字符 / ${info.nodes} 节点`)
      console.log(`挑战       ${info.challenge ? '⚠️ 是' : '否'}`)
      console.log(`开头       ${info.head}`)
    } catch (error) {
      console.log(`失败: ${error.message.slice(0, 150)}`)
    }
    console.log('')
  }

  // 优雅关闭
  try {
    const session = await browser.newBrowserCDPSession()
    await session.send('Browser.close')
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 40; i += 1) {
    if (child.exitCode !== null) break
    await sleep(250)
  }
  try {
    child.kill()
  } catch {
    /* ignore */
  }
}

main().catch((error) => {
  console.error(`失败: ${error.message}`)
  process.exit(1)
})
