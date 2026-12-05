// 启动开发版 Electron 并截图，用于检查接线后的真实界面。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const userData = path.join(here, '.shot-userdata')
const outDir = path.join(here, 'shots')
const PORT = 9355

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function probe() {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${PORT}/json/version`, { timeout: 1200 }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve(body))
    })
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('timeout'))
    })
  })
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true })
  fs.mkdirSync(userData, { recursive: true })

  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawn(electronExe, [mainEntry, `--remote-debugging-port=${PORT}`], {
    cwd: weaveRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d) => {
    const text = d.toString()
    if (/WEAVE_(WINDOW|PLUGINS|MCP)_READY|Error/i.test(text)) process.stdout.write(`  [app] ${text}`)
  })

  for (let i = 0; i < 60; i += 1) {
    try {
      await probe()
      break
    } catch {
      await sleep(400)
    }
  }

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
  let page
  for (let i = 0; i < 40 && !page; i += 1) {
    for (const ctx of browser.contexts()) {
      for (const p of ctx.pages()) if (p.url().includes('index.html')) page = p
    }
    if (!page) await sleep(300)
  }
  if (!page) throw new Error('没找到应用页面')

  await page.waitForTimeout(2500)
  await page.screenshot({ path: path.join(outDir, 'app-1-main.png') })
  console.log('ok app-1-main')

  // 视图切换：五视图逐个截图
  for (const mode of ['icons', 'list', 'content', 'wall']) {
    await page.locator('[data-view-mode="' + mode + '"]').first().click().catch(() => {})
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(outDir, 'app-view-' + mode + '.png') })
    console.log('ok app-view-' + mode)
  }
  await page.locator('[data-view-mode="detail"]').first().click().catch(() => {})
  await page.waitForTimeout(300)

  // 侧栏切到图标栏
  await page.evaluate(() => {
    const btn = document.querySelector('[aria-label*="侧栏"], .shell-sidebar__toggle, aside button')
    btn?.click()
  })
  await page.waitForTimeout(500)
  await page.screenshot({ path: path.join(outDir, 'app-2-rail.png') })
  console.log('ok app-2-rail')

  // 助手入口联动：点状态栏的 AI 入口，面板应出现；再点应收起。
  const before = await page.locator('.assistant').count()
  await page.locator('.shell-statusbar__ai').first().click().catch(() => {})
  await page.waitForTimeout(600)
  const opened = await page.locator('.assistant').count()
  await page.locator('.shell-statusbar__ai').first().click().catch(() => {})
  await page.waitForTimeout(600)
  const closed = await page.locator('.assistant').count()
  console.log('助手入口: before=' + before + ' opened=' + opened + ' closed=' + closed)
  // 面板默认是开着的，所以断言「每次点击都翻转状态」，而不是「点开再点关」。
  if (opened !== before && closed !== opened) console.log('ok assistantEntry')
  else console.log('FAIL assistantEntry')

  // 采集一些结构信息
  const info = await page.evaluate(() => ({
    sidebar: Boolean(document.querySelector('aside')),
    statusbarAiEntry: Boolean(document.querySelector('[aria-label*="助手"], .shell-status__ai')),
    fileRows: document.querySelectorAll('.filerow').length,
    addressInput: document.querySelectorAll('.location__input, [class*="location"] input').length,
  }))
  console.log('结构:', JSON.stringify(info))

  await browser.close().catch(() => {})
  child.kill()
  await sleep(1200)
}

main().catch((error) => {
  console.error(`失败：${error.message}`)
  process.exit(1)
})