// Chrome 144+ 的 chrome://inspect 开关只暴露 WebSocket，不提供 /json/version。
// 所以直接从 DevToolsActivePort 读 ws 路径，用原生 WebSocket 说 CDP。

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

function readEndpoint() {
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n')
  return { port: Number(port), wsUrl: `ws://127.0.0.1:${port}${wsPath}` }
}

async function main() {
  const { port, wsUrl } = readEndpoint()
  console.log(`端口 ${port}`)
  console.log(`ws   ${wsUrl.slice(0, 70)}…`)

  const socket = new WebSocket(wsUrl)
  const pending = new Map()
  let nextId = 1

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`${method} 超时`))
        }
      }, 15000)
    })

  socket.addEventListener('message', (event) => {
    let message
    try {
      message = JSON.parse(event.data)
    } catch {
      return
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    }
  })

  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true })
    setTimeout(() => reject(new Error('连接超时')), 20000)
  })
  console.log('WebSocket 已连接')

  const version = await send('Browser.getVersion')
  console.log(`浏览器：${version.product}`)

  const { targetInfos } = await send('Target.getTargets')
  const pages = targetInfos.filter((t) => t.type === 'page')
  console.log(`页面 target 数：${pages.length}`)
  for (const page of pages.slice(0, 6)) {
    console.log(`  - ${page.title?.slice(0, 50) ?? '(无标题)'}  ${page.url.slice(0, 70)}`)
  }

  console.log('\nCDP 通路验证成功。')
  socket.close()
}

main().catch((error) => {
  console.error(`失败：${error.message}`)
  process.exit(1)
})
