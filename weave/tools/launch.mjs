// Launch the packaged build for a human to look at, then capture screenshots.
//
// The app is spawned detached so it keeps running after this script exits: the
// point is to leave a real window on screen, not to run a test.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const repoRoot = path.resolve(weaveRoot, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'package.json'), 'utf8'))
const appDir = path.join(repoRoot, 'release', `weave-${pkg.version}-win-x64`)
const exe = path.join(appDir, 'Weave.exe')
const outDir = path.join(weaveRoot, 'shots')
const PORT = 9333

fs.mkdirSync(outDir, { recursive: true })

function probe() {
  return new Promise((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${PORT}/json/version`, { timeout: 1500 }, (response) => {
      let body = ''
      response.on('data', (c) => (body += c))
      response.on('end', () => resolve(body))
    })
    request.on('error', reject)
    request.on('timeout', () => {
      request.destroy()
      reject(new Error('timeout'))
    })
  })
}

async function waitForDevtools(attempts = 60) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      return JSON.parse(await probe())
    } catch {
      await new Promise((r) => setTimeout(r, 400))
    }
  }
  throw new Error('devtools did not come up')
}

if (!fs.existsSync(exe)) {
  console.error(`打包版不存在：${exe}`)
  console.error('先运行：node tools/package.mjs')
  process.exit(1)
}

// Detached so the window survives this process exiting.
const env = { ...process.env, WEAVE_SHOW: '1' }
delete env.ELECTRON_RUN_AS_NODE
delete env.WEAVE_USERDATA

const child = spawn(exe, [`--remote-debugging-port=${PORT}`], {
  cwd: appDir,
  env,
  detached: true,
  stdio: 'ignore',
})
child.unref()

console.log(`已启动 Weave（pid ${child.pid}），窗口正在打开…`)

const version = await waitForDevtools()
console.log(`CDP: ${version.Browser}`)

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
let page
for (let i = 0; i < 40 && !page; i += 1) {
  for (const context of browser.contexts()) {
    for (const candidate of context.pages()) {
      if (candidate.url().includes('index.html')) page = candidate
    }
  }
  if (!page) await new Promise((r) => setTimeout(r, 300))
}
if (!page) throw new Error('没找到应用页面')

await page.waitForTimeout(2500)

const shots = []
async function shot(name, label) {
  const file = path.join(outDir, name)
  await page.screenshot({ path: file })
  shots.push({ file, label })
}

// 1. 默认视图：文件 + 助手面板
await shot('show-1-default.png', '默认视图')

// 2. 打开一个网站，演示文件夹与网页并排
await page.evaluate(async () => {
  await window.weave.browser.listPanes()
})
await page.keyboard.press('Control+Shift+K')
await page.waitForTimeout(500)
await page.screenshot({ path: path.join(outDir, 'show-2-palette.png') })
shots.push({ file: path.join(outDir, 'show-2-palette.png'), label: '命令面板' })
await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// 3. 设置页
await page.keyboard.press('Control+,')
await page.waitForTimeout(700)
await page.locator('.settings__tab', { hasText: '快捷键' }).first().click()
await page.waitForTimeout(400)
await shot('show-3-settings.png', '设置 · 快捷键表')
await page.keyboard.press('Escape')
await page.waitForTimeout(400)

// 4. 插件页
await page.locator('.assistant__tab', { hasText: '插件' }).first().click().catch(() => {})
await page.waitForTimeout(600)
await shot('show-4-plugins.png', '插件页')

await browser.close()

console.log('\n截图：')
for (const item of shots) console.log(`  ${item.label}  ${item.file}`)
console.log(`\nWeave 仍在运行（pid ${child.pid}）。用完可以关掉窗口。`)
