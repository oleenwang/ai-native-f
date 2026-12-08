// 状态完整性验收（C 类）。
//
// 应用自己的持久状态会被破坏：版本升级、手工编辑、半截写入、两个实例同时写。
// 这一类的共同点是**用户无法自救** —— 应用打不开或点不动，他不会想到去清
// localStorage。所以恢复路径必须自己容错。
//
// 用户报的"顶部标签点不动"就是这一类：localStorage 里有三个 id 相同的标签。
// 这里把那次的真实坏数据当作固定用例，防止回归。
//
// 做法：把各种坏状态直接写进 localStorage，然后**启动应用**，看它还活不活、
// 能不能正常操作。每条用例都断言"应用可用"，而不只是"没崩"。

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

const sandbox = fs.mkdtempSync(path.join(weaveRoot, 'shots', '.state-integrity-'))
const userData = path.join(sandbox, 'userdata')
const folder = path.join(sandbox, 'files')
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(folder, { recursive: true })
fs.writeFileSync(path.join(folder, 'a.txt'), 'a\n')
fs.writeFileSync(path.join(folder, 'b.md'), '# b\n')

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

async function waitForDevtools(port, timeoutMs = 45000) {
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

/**
 * 起一次应用：先把 badState 写进 localStorage，然后看它是否还能用。
 *
 * 同一份 userData 反复用：先起一次拿到 origin 的 localStorage 句柄写入坏数据，
 * 再重启验证恢复路径。
 */
async function runCase(name, seedScript) {
  const port = await freePort()
  const child = spawn(electronExe, [path.join(weaveRoot, 'electron', 'main.cjs'), `--remote-debugging-port=${port}`], {
    cwd: weaveRoot,
    stdio: 'ignore',
    env: (() => {
      const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
      delete env.ELECTRON_RUN_AS_NODE
      return env
    })(),
  })
  const kill = () => {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
    } catch {
      /* 已退出 */
    }
  }

  try {
    if (!(await waitForDevtools(port))) return { ok: false, reason: 'devtools 没起来' }
    const { chromium } = await import('playwright-core')
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    let page = null
    for (let attempt = 0; attempt < 60 && !page; attempt += 1) {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (candidate.url().includes('index.html')) page = candidate
        }
      }
      if (!page) await new Promise((resolve) => setTimeout(resolve, 300))
    }
    if (!page) {
      await browser.close().catch(() => {})
      return { ok: false, reason: '没有页面' }
    }
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)))
    await page.waitForTimeout(1200)

    // 写入坏状态，然后重载，让恢复路径真的跑一遍
    await page.evaluate(seedScript)
    await page.reload()
    await page.waitForTimeout(2500)

    // 应用可用的判定标准：能渲染出主壳、能列出目录、标签只有一个 active
    const usable = await page.evaluate(async (target) => {
      const shell = document.querySelector('.app') !== null
      const tabs = document.querySelectorAll('.titlebar__tab').length
      const active = document.querySelectorAll('.titlebar__tab--active').length
      const input = document.querySelector('.location__input')
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, target)
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      }
      await new Promise((r) => setTimeout(r, 1500))
      const rows = document.querySelectorAll('.filerow').length
      return { shell, tabs, active, rows }
    }, folder)

    await browser.close().catch(() => {})
    return {
      ok: usable.shell && usable.tabs >= 1 && usable.active === 1 && usable.rows >= 2 && pageErrors.length === 0,
      usable,
      pageErrors,
    }
  } finally {
    kill()
    await new Promise((resolve) => setTimeout(resolve, 1200))
  }
}

const KEY = 'weave.state.v1'

try {
  // 1) 完全不是 JSON
  {
    const result = await runCase('not-json', `localStorage.setItem('${KEY}', '这不是 JSON {{{')`)
    check(
      '坏状态：localStorage 不是 JSON 时仍能启动并浏览',
      result.ok,
      JSON.stringify(result.usable ?? result.reason) + (result.pageErrors?.length ? ` err=${result.pageErrors[0].slice(0, 60)}` : ''),
    )
  }

  // 2) JSON 但顶层不是对象
  {
    const result = await runCase('wrong-shape', `localStorage.setItem('${KEY}', '"just a string"')`)
    check('坏状态：顶层是字符串时仍能启动', result.ok, JSON.stringify(result.usable ?? result.reason))
  }

  // 3) tabs 不是数组
  {
    const result = await runCase(
      'tabs-not-array',
      `localStorage.setItem('${KEY}', JSON.stringify({ version: 1, data: { tabs: 'oops', activeTabId: 'x' } }))`,
    )
    check('坏状态：tabs 不是数组时仍能启动', result.ok, JSON.stringify(result.usable ?? result.reason))
  }

  // 4) 用户报的那个 bug：三个标签 id 相同
  {
    const tab = { id: 'tab-2', panes: [], layouts: {}, activePaneId: 'pane-1' }
    const result = await runCase(
      'duplicate-tab-ids',
      `localStorage.setItem('${KEY}', JSON.stringify({ version: 1, data: { tabs: [
        ${JSON.stringify(tab)}, ${JSON.stringify(tab)}, ${JSON.stringify(tab)}
      ], activeTabId: 'tab-2' } }))`,
    )
    check(
      '坏状态：标签 id 重复时恢复成唯一 active（用户报的那个 bug）',
      result.ok,
      JSON.stringify(result.usable ?? result.reason),
    )
  }

  // 5) 未知版本号
  {
    const result = await runCase(
      'unknown-version',
      `localStorage.setItem('${KEY}', JSON.stringify({ version: 999, data: { tabs: [], activeTabId: null } }))`,
    )
    check('坏状态：未知版本号时仍能启动（安全降级）', result.ok, JSON.stringify(result.usable ?? result.reason))
  }

  // 6) 字段类型全错
  {
    const result = await runCase(
      'bad-field-types',
      `localStorage.setItem('${KEY}', JSON.stringify({ version: 1, data: {
        tabs: [{ id: 123, panes: null }], activeTabId: {}, bookmarks: 'no', workspaces: 42,
        theme: 7, assistantOpen: 'yes', assistantHeight: 'tall'
      } }))`,
    )
    check('坏状态：字段类型全错时仍能启动', result.ok, JSON.stringify(result.usable ?? result.reason))
  }

  // 7) 超大数组（1000 个标签）不能让启动变慢到不可用
  {
    const tabs = Array.from({ length: 1000 }, (_, i) => ({
      id: `tab-${i + 1}`,
      panes: [{ id: `pane-${i + 1}`, kind: 'files', location: { kind: 'file', path: folder } }],
      layouts: {},
      activePaneId: `pane-${i + 1}`,
    }))
    const started = Date.now()
    const result = await runCase(
      'huge-tabs',
      `localStorage.setItem('${KEY}', JSON.stringify({ version: 1, data: { tabs: ${JSON.stringify(tabs)}, activeTabId: 'tab-1' } }))`,
    )
    check(
      '坏状态：1000 个标签时仍可用（不卡死）',
      result.ok,
      `${Date.now() - started}ms · ${JSON.stringify(result.usable ?? result.reason)}`,
    )
  }
} catch (error) {
  check('状态完整性验收跑通（没有中途抛异常）', false, String(error?.message ?? error))
} finally {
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
console.log(`\n${results.length - failed.length}/${results.length} state integrity checks passed`)
process.exit(failed.length ? 1 : 0)
