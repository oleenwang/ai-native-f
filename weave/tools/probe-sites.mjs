// 用 ws 直连（不是 connectOverCDP）驱动日常 Chrome，测试 gsmarena 与 lazada。
//
// Chrome 144+ 的 chrome://inspect 开关只暴露 WebSocket，不提供 /json/version，
// 所以 Playwright 的 connectOverCDP 会 404；改用 chromium.connect(wsUrl)。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'

const portFile = path.join(
  process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
  'Google',
  'Chrome',
  'User Data',
  'DevToolsActivePort',
)

const TARGETS = [
  { name: 'GSMArena', url: 'https://www.gsmarena.com/' },
  { name: 'Lazada', url: 'https://www.lazada.com.my/' },
]

function readEndpoint() {
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n')
  return `ws://127.0.0.1:${Number(port)}${wsPath}`
}

async function main() {
  const wsUrl = readEndpoint()
  console.log(`连接日常 Chrome：ws://127.0.0.1:…${wsUrl.slice(-20)}\n`)

  const browser = await chromium.connect(wsUrl, { timeout: 25000 })
  console.log(`已连接：${browser.version()}`)
  console.log(`上下文：${browser.contexts().length}\n`)

  const context = browser.contexts()[0]

  for (const target of TARGETS) {
    console.log(`=== ${target.name} ===`)
    const page = await context.newPage()
    try {
      const started = Date.now()
      const response = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 60000 })
      const loadMs = Date.now() - started

      // 给挑战脚本/客户端渲染一点时间
      await page.waitForTimeout(4000)

      const info = await page.evaluate(() => {
        const text = document.body ? document.body.innerText : ''
        const html = document.documentElement ? document.documentElement.outerHTML : ''
        return {
          title: document.title,
          url: location.href,
          textLength: text.length,
          head: text.replace(/\s+/g, ' ').slice(0, 150),
          challenge: /just a moment|attention required|checking your browser|verify you are human|请稍候|验证|cf-browser-verification|challenge-platform/i.test(
            document.title + ' ' + text.slice(0, 800) + ' ' + html.slice(0, 3000),
          ),
          cookieCount: document.cookie ? document.cookie.split(';').filter(Boolean).length : 0,
          domNodes: document.querySelectorAll('*').length,
        }
      })

      console.log(`HTTP 状态    ${response ? response.status() : '—'}`)
      console.log(`加载耗时     ${loadMs} ms`)
      console.log(`标题         ${info.title}`)
      console.log(`最终 URL     ${info.url}`)
      console.log(`正文长度     ${info.textLength}`)
      console.log(`DOM 节点数   ${info.domNodes}`)
      console.log(`cookie 数    ${info.cookieCount}`)
      console.log(`挑战页面     ${info.challenge ? '⚠️ 是' : '否'}`)
      console.log(`正文开头     ${info.head}`)
    } catch (error) {
      console.log(`失败：${error.message.slice(0, 200)}`)
    }
    console.log('')
    await page.close().catch(() => {})
  }

  console.log('（不关闭你的 Chrome）')
  await browser.close().catch(() => {})
}

main().catch((error) => {
  console.error(`失败：${error.message}`)
  process.exit(1)
})
