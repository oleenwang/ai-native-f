// 交付形态验收（E 类）：**对打包出来的二进制**跑，而不是对源码跑。
//
// 为什么必须有这一套：之前 1073 项验收全部跑在 `electron main.cjs` + `dist/`，
// 没有一项跑在真正发布的 `Weave.exe` 上。结果用户一装上就撞到：
//   - 打包版没有 git → 顶栏每个目录都挂「找不到 git 命令」
//   - 标签 id 撞车 → 顶部点不动
// 两个都只在"as-delivered"形态下才暴露。
//
// SQLite 的说法：it is so important to test the code in an as-delivered
// configuration. 这一套就是干这件事。
//
// 前置：先跑 node tools/package.mjs。找不到产物时**跳过而不是失败**，
// 这样 CI 里没打包也能过，但一旦有产物就必须真验。

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const releaseRoot = path.resolve(weaveRoot, '..', 'release')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}
function skip(name, why) {
  results.push({ name, ok: true, skipped: true, detail: why })
  console.log(`SKIP  ${name}  -- ${why}`)
}

/** 找最新的打包目录。 */
function findPackaged() {
  if (!fs.existsSync(releaseRoot)) return null
  const dirs = fs
    .readdirSync(releaseRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^weave-.*-win-x64$/.test(entry.name))
    .map((entry) => {
      const full = path.join(releaseRoot, entry.name)
      return { full, mtime: fs.statSync(full).mtimeMs }
    })
    .sort((a, b) => b.mtime - a.mtime)
  const latest = dirs[0]
  if (!latest) return null
  const exe = path.join(latest.full, 'Weave.exe')
  return fs.existsSync(exe) ? { dir: latest.full, exe } : null
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function waitForDevtools(port, timeoutMs = 60000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const request = http.get(`http://127.0.0.1:${port}/json/version`, { timeout: 1000 }, (response) => {
        response.resume()
        resolve(response.statusCode === 200)
      })
      request.on('error', () => resolve(false))
      request.on('timeout', () => {
        request.destroy()
        resolve(false)
      })
    })
    if (ok) return true
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

const sandbox = fs.mkdtempSync(path.join(weaveRoot, 'shots', '.packaged-'))
const userData = path.join(sandbox, 'userdata')
const folder = path.join(sandbox, 'files')
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(folder, { recursive: true })
fs.writeFileSync(path.join(folder, 'note.md'), '# 打包版测试\n\n这段文字来自打包版的真实预览。\n')
fs.writeFileSync(path.join(folder, 'data.csv'), '名称,数量\n苹果,3\n香蕉,5\n')
fs.mkdirSync(path.join(folder, '子目录'), { recursive: true })

const packaged = findPackaged()
let child = null
let browser = null
let appHandle = null

const killTree = () => {
  if (!child) return
  try {
    execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
  } catch {
    /* 已退出 */
  }
}

try {
  if (!packaged) {
    skip('交付形态：找到打包产物', 'release/ 下没有 weave-*-win-x64，先跑 tools/package.mjs')
  } else {
    check('交付形态：找到打包产物', true, path.relative(weaveRoot, packaged.dir))
    check('交付形态：可执行文件存在且非空', fs.statSync(packaged.exe).size > 10 * 1024 * 1024, `${Math.round(fs.statSync(packaged.exe).size / 1024 / 1024)} MB`)

    // 打包产物里必须有渲染层资源与协议处理器（as-delivered 的静态检查）
    const resources = path.join(packaged.dir, 'resources', 'app')
    check('交付形态：带 resources/app', fs.existsSync(resources))
    check(
      '交付形态：带渲染层 dist/index.html',
      fs.existsSync(path.join(resources, 'dist', 'index.html')),
    )

    /* 用官方 `_electron` API 启动**打包后的 exe**。
     *
     * 之前这里是自己 spawn + 轮询 /json/version + 固定 sleep，在回归里会偶发
     * 拿不到窗口（靠重试才过）。官方 API 的 launch 等应用可交互、close 有序，
     * flaky 的根因直接消失，顺带还能 `app.evaluate()` 进主进程。 */
    const { _electron: electronApi } = await import('playwright-core')
    const started = Date.now()
    const app = await electronApi.launch({
      executablePath: packaged.exe,
      args: [],
      cwd: packaged.dir,
      env: (() => {
        const env = { ...process.env, WEAVE_USERDATA: userData }
        delete env.ELECTRON_RUN_AS_NODE
        return env
      })(),
      timeout: 60000,
    })
    const coldMs = Date.now() - started
    const up = true
    appHandle = app

    check('交付形态：打包版能启动（应用可交互）', up, `${coldMs} ms`)
    check('交付形态：冷启动在 5 秒内', up && coldMs < 5000, `${coldMs} ms`)

    if (up) {
      let page = await app.firstWindow().catch(() => null)
      for (let attempt = 0; attempt < 40 && !page; attempt += 1) {
        page = await app.firstWindow().catch(() => null)
        if (!page) await new Promise((resolve) => setTimeout(resolve, 300))
      }
      check('交付形态：打包版渲染出主窗口', Boolean(page))
      if (page) {
        const pageErrors = []
        page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)))
        await page.waitForTimeout(2500)

        // 1) 能浏览真实目录
        const address = page.locator('.location__input').first()
        await address.click()
        await address.fill(folder)
        await address.press('Enter')
        await page.waitForTimeout(1500)
        const rows = await page.locator('.filerow').count()
        check('交付形态：打包版列出一个真实目录', rows >= 3, `${rows} 行`)

        // 2) 预览能出来（协议 + worker + Preact 都在打包环境里跑）
        await page.mouse.move(10, 500)
        await page.waitForTimeout(300)
        await page.locator('.filerow', { hasText: 'note.md' }).first().hover()
        await page.waitForTimeout(1200)
        const cardText = await page.locator('.hovercard').first().innerText().catch(() => '')
        check(
          '交付形态：打包版能预览文件内容（不是空白）',
          cardText.includes('打包版测试'),
          cardText.replace(/\s+/g, ' ').slice(0, 60),
        )

        // 3) CSV 表格（markdown/CSV 解析在打包后仍然可用）
        await page.mouse.move(10, 500)
        await page.waitForTimeout(500)
        await page.locator('.filerow', { hasText: 'data.csv' }).first().hover()
        await page.waitForTimeout(1200)
        const tableRows = await page.locator('.hovercard .preview__table tbody tr').count()
        check('交付形态：打包版能渲染 CSV 表格', tableRows >= 2, `${tableRows} 行`)

        // 4) 标签页可点（这是用户报过的 bug，必须在交付形态里守住）
        await page.mouse.move(10, 500)
        await page.keyboard.press('Control+t')
        await page.waitForTimeout(700)
        const tabSwitch = await page.evaluate(async () => {
          const tabs = [...document.querySelectorAll('.titlebar__tab')]
          if (tabs.length < 2) return { ok: false, count: tabs.length }
          const addr = () => document.querySelector('.location__input')?.value ?? ''
          tabs[0].click()
          await new Promise((r) => setTimeout(r, 400))
          const afterFirst = addr()
          tabs[tabs.length - 1].click()
          await new Promise((r) => setTimeout(r, 400))
          return {
            ok: true,
            count: tabs.length,
            afterFirst,
            afterLast: addr(),
            active: document.querySelectorAll('.titlebar__tab--active').length,
          }
        })
        check(
          '交付形态：打包版标签能切换且只有一个 active',
          tabSwitch.ok === true && tabSwitch.active === 1,
          JSON.stringify(tabSwitch),
        )

        // 5) 侧边栏可点
        const sidebar = await page.evaluate(async () => {
          const items = [...document.querySelectorAll('button.shell-item')]
          const target = items.find((b) => /^[A-Z]:$/.test(b.getAttribute('aria-label') ?? ''))
          if (!target) return { ok: false }
          const addr = () => document.querySelector('.location__input')?.value ?? ''
          const before = addr()
          target.click()
          await new Promise((r) => setTimeout(r, 900))
          return { ok: true, label: target.getAttribute('aria-label'), before, after: addr() }
        })
        check(
          '交付形态：打包版侧边栏能导航',
          sidebar.ok === true && sidebar.before !== sidebar.after,
          JSON.stringify(sidebar),
        )

        // 6) 没装 git 时顶栏不报警（用户报过的第二条）
        const gitBadge = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="titlebar-git"]')
          return { text: (el?.textContent ?? '').trim(), state: el?.getAttribute('data-git-state') ?? null }
        })
        check(
          '交付形态：没装 git 时顶栏不出现报警文字',
          !/找不到 git|无 Git/.test(gitBadge.text),
          JSON.stringify(gitBadge),
        )

        check('交付形态：打包版没有未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))
      }
      if (appHandle) await appHandle.close().catch(() => {})
    }
  }
} catch (error) {
  check('交付形态验收跑通（没有中途抛异常）', false, String(error?.message ?? error))
} finally {
  killTree()
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true })
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
}

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} packaged checks passed`)
process.exit(failed.length ? 1 : 0)
