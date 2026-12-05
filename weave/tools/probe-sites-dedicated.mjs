// 用专属 profile 的真实 Chrome 访问 gsmarena 与 lazada。
// 这条路径已在本机验证 9/9（见 spike-cdp-automation.mjs）。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const profileDir = path.join(here, '.sites-profile')

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].find((p) => fs.existsSync(p))

const TARGETS = [
  { name: 'GSMArena', url: 'https://www.gsmarena.com/' },
  { name: 'Lazada (MY)', url: 'https://www.lazada.com.my/' },
  { name: 'Lazada (SG)', url: 'https://www.lazada.sg/' },
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function clearLocks(dir) {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
    try {
      fs.rmSync(path.join(dir, name), { force: true })
    } catch {
      /* ignore */
    }
  }
}

async function launch() {
  fs.mkdirSync(profileDir, { recursive: true })
  const portFile = path.join(profileDir, 'DevToolsActivePort')

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    clearLocks(profileDir)
    fs.rmSync(portFile, { force: true })
    const child = spawn(
      CHROME,
      [
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1440,960',
      ],
      { stdio: 'ignore' },
    )
    for (let i = 0; i < 80; i += 1) {
      if (fs.existsSync(portFile)) {
        const [port] = fs.readFileSync(portFile, 'utf8').trim().split('\n')
        if (port) return { child, port: Number(port) }
      }
      if (child.exitCode !== null) break
      await sleep(250)
    }
    try {
      child.kill()
    } catch {
      /* ignore */
    }
    await sleep(2000)
  }
  throw new Error('专属 profile 启动失败')
}

async function shutdown(browser, child) {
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
  await sleep(1500)
}

async function main() {
  console.log(`Chrome: ${CHROME}`)
  console.log(`profile: ${profileDir}\n`)

  const { child, port } = await launch()
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  console.log(`已连接: ${browser.version()}\n`)

  const context = browser.contexts()[0]

  for (const target of TARGETS) {
    console.log(`=== ${target.name} ===`)
    const page = await context.newPage()
    try {
      const started = Date.now()
      const response = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 60000 })
      const loadMs = Date.now() - started
      await sleep(4000)

      const info = await page.evaluate(() => {
        const text = document.body ? document.body.innerText : ''
        const html = document.documentElement ? document.documentElement.outerHTML : ''
        return {
          title: document.title,
          url: location.href,
          textLength: text.length,
          head: text.replace(/\s+/g, ' ').slice(0, 180),
          challenge: /just a moment|attention required|checking your browser|verify you are human|请稍候|验证|cf-browser-verification|challenge-platform/i.test(
            document.title + ' ' + text.slice(0, 800) + ' ' + html.slice(0, 4000),
          ),
          nodes: document.querySelectorAll('*').length,
        }
      })

      console.log(`HTTP         ${response ? response.status() : '—'}`)
      console.log(`耗时         ${loadMs} ms`)
      console.log(`标题         ${info.title}`)
      console.log(`最终 URL     ${info.url}`)
      console.log(`正文长度     ${info.textLength}`)
      console.log(`DOM 节点     ${info.nodes}`)
      console.log(`挑战页面     ${info.challenge ? '⚠️ 是' : '否'}`)
      console.log(`正文开头     ${info.head}`)
    } catch (error) {
      console.log(`失败：${error.message.slice(0, 200)}`)
    }
    console.log('')
    await page.close().catch(() => {})
  }

  await shutdown(browser, child)
}

main().catch((error) => {
  console.error(`失败：${error.message}`)
  process.exit(1)
})
