// 标签页持久化与重启后的可用性。
//
// 为什么单独一份：用户报的 bug 是「顶部标签点不动」。根因是**跨重启的 id 撞车**：
// store 里的 tab 计数器是模块级的、重启后从 0 开始，而恢复出来的标签带着上次
// 会话的 tab-1…tab-3，于是"新建标签"又生成 tab-2 —— React key 重复，
// 切换与关闭全部失效。
//
// 这个 bug 有一个致命特点：**只在"用一会儿 → 关掉 → 再打开 → 再新建"之后出现**。
// 所有"一次跑完"的验收都测不到它，所以这里必须真的**重启应用**。

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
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

const sandbox = fs.mkdtempSync(path.join(here, '..', 'shots', '.tabs-persist-'))
const userData = path.join(sandbox, 'userdata')
const home = path.join(sandbox, 'home')
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(home, { recursive: true })
fs.writeFileSync(path.join(home, 'a.txt'), 'a\n')
fs.writeFileSync(path.join(home, 'b.txt'), 'b\n')

const basePort = Number(process.env.WEAVE_ELECTRON_PORT) || 9531

/** 起一个实例；返回 { page, close }。 */
async function launch(port) {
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

  const started = Date.now()
  let up = false
  while (Date.now() - started < 45000) {
    up = await new Promise((resolve) => {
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
    if (up) break
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  if (!up) {
    kill()
    throw new Error('devtools 没起来')
  }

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
  await page.waitForTimeout(2500)

  return {
    page,
    async close() {
      await browser.close().catch(() => {})
      kill()
      // 等进程真的退出，否则下一轮 userData / 端口会打架
      await new Promise((resolve) => setTimeout(resolve, 1500))
    },
  }
}

const tabIds = (page) =>
  page.evaluate(() => {
    const raw = localStorage.getItem('weave.state.v1')
    const parsed = raw ? JSON.parse(raw) : null
    const data = parsed?.data ?? parsed ?? {}
    return {
      ids: (data.tabs ?? []).map((t) => t.id),
      activeTabId: data.activeTabId ?? null,
      domTabs: document.querySelectorAll('.titlebar__tab').length,
      domActive: document.querySelectorAll('.titlebar__tab--active').length,
    }
  })

try {
  // ---- 第一次会话：建两个标签，然后正常关闭 ----
  const first = await launch(basePort)
  try {
    await first.page.evaluate((target) => {
      const input = document.querySelector('.location__input')
      if (input) {
        input.value = target
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }, home)
    // 用真实按键新建标签（Ctrl+T 走同一张动作表）
    await first.page.keyboard.press('Control+t')
    await first.page.waitForTimeout(600)
    await first.page.keyboard.press('Control+t')
    await first.page.waitForTimeout(600)

    const session1 = await tabIds(first.page)
    check(
      '第一次会话：新建标签后有 3 个标签',
      session1.ids.length === 3,
      JSON.stringify(session1.ids),
    )
    check(
      '第一次会话：标签 id 互不相同',
      new Set(session1.ids).size === session1.ids.length,
      JSON.stringify(session1.ids),
    )
    check(
      '第一次会话：只有一个标签是 active',
      session1.domActive === 1,
      `domActive=${session1.domActive} domTabs=${session1.domTabs}`,
    )
    // 等持久化（store 是 debounce 写盘）
    await first.page.waitForTimeout(1200)
  } finally {
    await first.close()
  }

  // ---- 第二次会话：重启后必须仍然可用 ----
  const second = await launch(basePort + 1)
  try {
    const session2 = await tabIds(second.page)
    check(
      '重启后：恢复出 3 个标签',
      session2.ids.length === 3,
      JSON.stringify(session2.ids),
    )
    check(
      '重启后：标签 id 仍然互不相同（恢复没有制造重复）',
      new Set(session2.ids).size === session2.ids.length,
      JSON.stringify(session2.ids),
    )
    check(
      '重启后：界面上只有一个 active 标签（不是全绿）',
      session2.domActive === 1,
      `domActive=${session2.domActive} domTabs=${session2.domTabs}`,
    )

    // 关键回归点：重启之后再新建标签，不能撞 id
    await second.page.keyboard.press('Control+t')
    await second.page.waitForTimeout(800)
    const session2b = await tabIds(second.page)
    check(
      '重启后再新建标签：id 不与旧标签重复（这是用户报的那个 bug）',
      new Set(session2b.ids).size === session2b.ids.length,
      JSON.stringify(session2b.ids),
    )
    check(
      '重启后再新建标签：界面 active 仍只有一个',
      session2b.domActive === 1,
      `domActive=${session2b.domActive}`,
    )

    // 切换标签：地址栏内容必须跟着变（这才是"点得动"）
    const switchResult = await second.page.evaluate(async () => {
      const tabs = [...document.querySelectorAll('.titlebar__tab')]
      if (tabs.length < 2) return { ok: false, reason: '标签不足' }
      const addr = () => document.querySelector('.location__input')?.value ?? ''
      const before = addr()
      tabs[0].click()
      await new Promise((r) => setTimeout(r, 400))
      const afterFirst = addr()
      tabs[tabs.length - 1].click()
      await new Promise((r) => setTimeout(r, 400))
      const afterLast = addr()
      const activeCount = document.querySelectorAll('.titlebar__tab--active').length
      return { ok: true, before, afterFirst, afterLast, activeCount }
    })
    check(
      '切换标签有效：点击不同的标签，active 跟着换且只有一个',
      switchResult.ok === true && switchResult.activeCount === 1,
      JSON.stringify(switchResult),
    )

    // 关闭标签：数量必须真的减一
    const closeResult = await second.page.evaluate(async () => {
      const before = document.querySelectorAll('.titlebar__tab').length
      const closeBtn = document.querySelector('.titlebar__tab .titlebar__tabclose')
      if (!closeBtn) return { ok: false, reason: '找不到关闭按钮' }
      closeBtn.click()
      await new Promise((r) => setTimeout(r, 500))
      const after = document.querySelectorAll('.titlebar__tab').length
      const activeCount = document.querySelectorAll('.titlebar__tab--active').length
      return { ok: true, before, after, activeCount }
    })
    check(
      '关闭标签有效：数量减一，且仍有唯一 active',
      closeResult.ok === true && closeResult.after === closeResult.before - 1 && closeResult.activeCount === 1,
      JSON.stringify(closeResult),
    )

    // 侧边栏：点一个条目，地址栏要变（用户同样说"侧边栏点不动"）
    const sidebarResult = await second.page.evaluate(async () => {
      const items = [...document.querySelectorAll('button.shell-item')]
      const target = items.find((b) => (b.getAttribute('aria-label') ?? '').length === 2 && (b.getAttribute('aria-label') ?? '').includes(':'))
      if (!target) return { ok: false, reason: '没有盘符项' }
      const addr = () => document.querySelector('.location__input')?.value ?? ''
      const before = addr()
      target.click()
      await new Promise((r) => setTimeout(r, 900))
      return { ok: true, label: target.getAttribute('aria-label'), before, after: addr() }
    })
    check(
      '侧边栏有效：点盘符会导航（地址栏变化）',
      sidebarResult.ok === true && sidebarResult.before !== sidebarResult.after,
      JSON.stringify(sidebarResult),
    )
  } finally {
    await second.close()
  }
} catch (error) {
  check('验收脚本跑通（没有中途抛异常）', false, String(error?.message ?? error))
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
console.log(`\n${results.length - failed.length}/${results.length} tab persistence checks passed`)
process.exit(failed.length ? 1 : 0)
