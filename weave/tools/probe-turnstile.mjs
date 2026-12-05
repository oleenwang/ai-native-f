// 测 GSMArena 的 Turnstile 会不会在真实 Chrome 里自动通过。
// 轮询最多 60 秒，记录挑战何时消失、clearance 何时落库。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const profileDir = path.join(here, '.sites-profile')
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const URL_UNDER_TEST = 'https://www.gsmarena.com/'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const CHALLENGE_RE =
  /just a moment|attention required|checking your browser|verify you are human|请稍候|验证|turnstile|one quick check|cf-browser-verification|challenge-platform/i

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
  const portFile = path.join(profileDir, 'DevToolsActivePort')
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
    await sleep(250)
  }
  throw new Error('启动失败')
}

async function probe(page) {
  return page.evaluate((pattern) => {
    const text = document.body ? document.body.innerText : ''
    const html = document.documentElement ? document.documentElement.outerHTML : ''
    const re = new RegExp(pattern, 'i')
    return {
      title: document.title,
      url: location.href,
      textLength: text.length,
      challenge: re.test(document.title + ' ' + text.slice(0, 1200) + ' ' + html.slice(0, 4000)),
      head: text.replace(/\s+/g, ' ').slice(0, 100),
      cookies: document.cookie ? document.cookie.split(';').filter(Boolean).length : 0,
    }
  }, CHALLENGE_RE.source)
}

async function main() {
  const { child, port } = await launch()
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const page = await context.newPage()

  console.log(`访问 ${URL_UNDER_TEST}`)
  await page.goto(URL_UNDER_TEST, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {})

  let cleared = false
  let clearedAt = 0
  const started = Date.now()

  for (let i = 0; i < 30; i += 1) {
    await sleep(2000)
    const info = await probe(page)
    const elapsed = Date.now() - started
    const status = info.challenge ? '挑战中' : '已通过'
    console.log(
      `  +${String(Math.round(elapsed / 1000)).padStart(2)}s  ${status}  正文=${String(info.textLength).padStart(5)}  ` +
        `cookie=${info.cookies}  "${info.title.slice(0, 40)}"`,
    )
    if (!info.challenge && info.textLength > 500) {
      cleared = true
      clearedAt = elapsed
      break
    }
  }

  console.log('')
  if (cleared) {
    console.log(`✅ Turnstile 在 ${Math.round(clearedAt / 1000)} 秒内自动通过，无需人工`)
    const cookies = await context.cookies(URL_UNDER_TEST)
    const clearance = cookies.filter((c) => /cf_clearance|__cf|turnstile/i.test(c.name))
    console.log(`clearance 相关 cookie：${clearance.length} 个`)
    for (const c of clearance) console.log(`  - ${c.name} (${c.domain}) 到期 ${new Date(c.expires * 1000).toISOString().slice(0, 19)}`)
  } else {
    console.log('⚠️ 60 秒内未自动通过 —— 需要人工点一次，或该站点判定更严格')
  }

  const info = await probe(page)
  console.log(`\n最终：${info.title} | 正文 ${info.textLength} 字符`)
  console.log(`页面保持打开 60 秒，你可以观察/手动完成`)
  await sleep(60000)

  try {
    const session = await browser.newBrowserCDPSession()
    await session.send('Browser.close')
  } catch {
    /* ignore */
  }
  await sleep(2000)
  try {
    child.kill()
  } catch {
    /* ignore */
  }
}

main().catch((error) => {
  console.error(`失败：${error.message}`)
  process.exit(1)
})
