// 打开 gsmarena 并保持 Chrome 窗口开着，等用户手动完成 Turnstile。
// 不自动关闭 —— 用户点完之后，用 verify-clearance.mjs 验证 clearance 是否落库。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const profileDir = path.join(here, '.sites-profile')
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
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

async function main() {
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
      'https://www.gsmarena.com/',
    ],
    { detached: true, stdio: 'ignore' },
  )
  child.unref()

  for (let i = 0; i < 80; i += 1) {
    if (fs.existsSync(portFile)) break
    await sleep(250)
  }

  const [port] = fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').trim().split('\n') : [0]
  console.log(`Chrome 已启动（pid ${child.pid}），调试端口 ${port}`)
  console.log(`profile：${profileDir}`)
  console.log('')
  console.log('窗口里应该显示 "One quick check before you continue..."')
  console.log('请在那个窗口里完成验证（点一下即可）。')
  console.log('')
  console.log('完成后告诉我，我跑验证脚本确认 clearance 是否落库。')
}

main().catch((error) => {
  console.error(`失败：${error.message}`)
  process.exit(1)
})
