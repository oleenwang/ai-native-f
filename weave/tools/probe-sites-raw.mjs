// 最小 CDP 驱动：不依赖 Playwright，直接驱动日常 Chrome。
//
// 背景：Chrome 144+ 的 chrome://inspect 开关只暴露 WebSocket，
// 且 Playwright 的 connectOverCDP / connect 都会失败（社区已知问题）。
// 裸 CDP 完全可用，所以这里自己实现最少的几条命令。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const portFile = path.join(
  process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
  'Google',
  'Chrome',
  'User Data',
  'DevToolsActivePort',
)

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Set()

    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) reject(new Error(`${message.error.message}`))
        else resolve(message.result)
        return
      }
      for (const listener of this.listeners) listener(message)
    })
  }

  static async connect() {
    const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n')
    const socket = new WebSocket(`ws://127.0.0.1:${Number(port)}${wsPath}`)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true })
      setTimeout(() => reject(new Error('连接超时')), 15000)
    })
    return new Cdp(socket)
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify(payload))
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`${method} 超时`))
        }
      }, 45000)
    })
  }

  on(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  close() {
    this.socket.close()
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 在指定 URL 打开一个标签页，等页面稳定，返回快照，然后关掉。 */
async function visit(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })

  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Runtime.enable', {}, sessionId)

  const started = Date.now()
  await cdp.send('Page.navigate', { url }, sessionId)

  // 等 readyState 完成，最多 40 秒
  let ready = false
  for (let i = 0; i < 80; i += 1) {
    await sleep(500)
    try {
      const { result } = await cdp.send(
        'Runtime.evaluate',
        { expression: 'document.readyState', returnByValue: true },
        sessionId,
      )
      if (result?.value === 'complete') {
        ready = true
        break
      }
    } catch {
      /* 导航中，继续等 */
    }
  }
  const loadMs = Date.now() - started

  // 给客户端渲染/挑战脚本一点时间
  await sleep(4000)

  const { result } = await cdp.send(
    'Runtime.evaluate',
    {
      expression: `(() => {
        const text = document.body ? document.body.innerText : '';
        const html = document.documentElement ? document.documentElement.outerHTML : '';
        return {
          title: document.title,
          url: location.href,
          textLength: text.length,
          head: text.replace(/\\s+/g, ' ').slice(0, 200),
          challenge: /just a moment|attention required|checking your browser|verify you are human|请稍候|验证|cf-browser-verification|challenge-platform/i.test(
            document.title + ' ' + text.slice(0, 800) + ' ' + html.slice(0, 4000)),
          cookies: document.cookie ? document.cookie.split(';').filter(Boolean).length : 0,
          nodes: document.querySelectorAll('*').length,
          readyState: document.readyState,
        };
      })()`,
      returnByValue: true,
    },
    sessionId,
  )

  await cdp.send('Target.closeTarget', { targetId })
  return { ready, loadMs, ...result.value }
}

const TARGETS = [
  { name: 'GSMArena', url: 'https://www.gsmarena.com/' },
  { name: 'Lazada', url: 'https://www.lazada.com.my/' },
]

async function main() {
  const cdp = await Cdp.connect()
  const version = await cdp.send('Browser.getVersion')
  console.log(`日常 Chrome：${version.product}\n`)

  for (const target of TARGETS) {
    console.log(`=== ${target.name} ===`)
    try {
      const info = await visit(cdp, target.url)
      console.log(`readyState   ${info.readyState}（${info.ready ? '已加载' : '未完成'}）`)
      console.log(`加载耗时     ${info.loadMs} ms`)
      console.log(`标题         ${info.title}`)
      console.log(`最终 URL     ${info.url}`)
      console.log(`正文长度     ${info.textLength}`)
      console.log(`DOM 节点数   ${info.nodes}`)
      console.log(`cookie 数    ${info.cookies}`)
      console.log(`挑战页面     ${info.challenge ? '⚠️ 是' : '否'}`)
      console.log(`正文开头     ${info.head}`)
    } catch (error) {
      console.log(`失败：${error.message.slice(0, 200)}`)
    }
    console.log('')
  }

  cdp.close()
}

main().catch((error) => {
  console.error(`失败：${error.message}`)
  process.exit(1)
})
