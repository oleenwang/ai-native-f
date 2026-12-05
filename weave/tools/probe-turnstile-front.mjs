// 验证假设：Turnstile 不通过是因为标签页在后台（不可见）。
// 用 Page.bringToFront 把标签页切到前台，再看挑战是否消失。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const profileDir = path.join(here, '.sites-profile')
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const TARGET = 'https://www.gsmarena.com/'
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
      '--start-maximized',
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

async function state(page) {
  return page.evaluate((pattern) => {
    const text = document.body ? document.body.innerText : ''
    const html = document.documentElement ? document.documentElement.outerHTML : ''
    const frames = [...document.querySelectorAll('iframe')].map((f) => f.src || f.id || '(inline)')
    return {
      title: document.title,
      textLength: text.length,
      challenge: new RegExp(pattern, 'i').test(document.title + ' ' + text.slice(0, 1200) + ' ' + html.slice(0, 4000)),
      visibility: document.visibilityState,
      focused: document.hasFocus(),
      frames,
      head: text.replace(/\s+/g, ' ').slice(0, 90),
    }
  }, CHALLENGE_RE.source)
}

async function main() {
  const { child, port } = await launch()
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  const page = await context.newPage()

  await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {})
  await sleep(2000)

  const before = await state(page)
  console.log('切前台之前：')
  console.log(`  可见性 ${before.visibility}  焦点 ${before.focused}  挑战 ${before.challenge}  正文 ${before.textLength}`)
  console.log(`  iframe: ${before.frames.length ? before.frames.map((f) => f.slice(0, 60)).join(' | ') : '无'}`)

  // 关键动作：把标签页切到前台
  await page.bringToFront().catch(() => {})
  await sleep(1500)

  const afterFront = await state(page)
  console.log('\n切前台之后：')
  console.log(`  可见性 ${afterFront.visibility}  焦点 ${afterFront.focused}  挑战 ${afterFront.challenge}`)

  console.log('\n轮询（最多 60 秒）：')
  let cleared = false
  for (let i = 0; i < 30; i += 1) {
    await sleep(2000)
    const info = await state(page)
    console.log(
      `  +${String((i + 1) * 2).padStart(2)}s  可见=${info.visibility}  焦点=${info.focused}  ` +
        `挑战=${info.challenge ? '是' : '否'}  正文=${String(info.textLength).padStart(5)}  "${info.title.slice(0, 36)}"`,
    )
    if (!info.challenge && info.textLength > 500) {
      cleared = true
      break
    }
  }

  console.log('')
  if (cleared) {
    console.log('✅ 切到前台后 Turnstile 自动通过')
    const cookies = await context.cookies(TARGET)
    const cf = cookies.filter((c) => /cf_clearance|__cf|turnstile/i.test(c.name))
    console.log(`clearance cookie：${cf.length} 个`)
    for (const c of cf) console.log(`  - ${c.name}  ${c.domain}  到期 ${new Date(c.expires * 1000).toISOString().slice(0, 19)}`)
  } else {
    console.log('⚠️ 仍未通过 —— 需要人工交互')
    const info = await state(page)
    console.log(`  最终可见性 ${info.visibility} 焦点 ${info.focused}`)
    console.log(`  iframe: ${info.frames.map((f) => f.slice(0, 70)).join(' | ') || '无'}`)
  }

  console.log('\n页面保持 90 秒，你可以手动完成挑战')
  await sleep(90000)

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
