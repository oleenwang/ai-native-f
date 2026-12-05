// 连接用户正在运行的日常 Chrome（chrome://inspect 开关已开启），
// 测试能否读取 gsmarena 与 lazada —— 这两个站点都有较强的机器人检测。

import { chromium } from 'playwright-core'

const ENDPOINT = 'http://127.0.0.1:9222'
const TARGETS = [
  { name: 'gsmarena', url: 'https://www.gsmarena.com/' },
  { name: 'lazada', url: 'https://www.lazada.com.my/' },
]

function line(label, value) {
  console.log(`${label}: ${value}`)
}

async function main() {
  console.log('连接日常 Chrome…')
  const browser = await chromium.connectOverCDP(ENDPOINT, { timeout: 20000 })
  line('浏览器版本', browser.version())
  line('已有上下文数', browser.contexts().length)

  const context = browser.contexts()[0]
  const existing = context.pages()
  line('已有标签页数', existing.length)
  for (const p of existing.slice(0, 5)) line('  -', p.url().slice(0, 90))

  for (const target of TARGETS) {
    console.log(`\n=== ${target.name} ===`)
    const page = await context.newPage()
    try {
      const response = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 45000 })
      line('HTTP 状态', response ? response.status() : '无响应')
      await page.waitForTimeout(3000)

      const info = await page.evaluate(() => ({
        title: document.title,
        url: location.href,
        bodyLength: document.body ? document.body.innerText.length : 0,
        head: document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 120) : '',
        hasChallenge:
          /just a moment|attention required|checking your browser|verify you are human|请稍候|验证/i.test(
            document.title + ' ' + (document.body ? document.body.innerText.slice(0, 500) : ''),
          ),
        cookieCount: document.cookie ? document.cookie.split(';').length : 0,
      }))

      line('标题', info.title)
      line('最终 URL', info.url)
      line('正文长度', info.bodyLength)
      line('是否出现挑战', info.hasChallenge ? '⚠️ 是' : '否')
      line('正文开头', info.head)
    } catch (error) {
      line('失败', error.message.slice(0, 160))
    }
    await page.close().catch(() => {})
  }

  // 不关闭浏览器：这是用户自己的 Chrome
  console.log('\n（不关闭 Chrome —— 这是你正在用的浏览器）')
  await browser.close().catch(() => {})
}

main().catch((error) => {
  console.error(`连接失败：${error.message}`)
  console.error('如果 Chrome 里弹出了授权对话框，请点"允许"后重试。')
  process.exit(1)
})
