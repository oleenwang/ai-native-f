// 预览卡的**交互时序**验收。
//
// 为什么单独一份：预览卡不难在"能不能出来"，难在"鼠标动的时候稳不稳"。
// 用户报的「预览图一闪就没了」就是行与行之间切换时，上一行挂的关闭定时器
// 没被取消 —— 180ms 打开、220ms 又被关掉。这类 bug 只有**模拟连续的鼠标移动**
// 才测得出来；单点 hover 再等 1 秒永远是绿。
//
// 所以这里测的是时序，不是渲染：
//   1. 停在原地 → 卡片稳定存在（不闪）
//   2. 逐行下移 → 卡片始终存在（内容可以换，但不能消失）
//   3. 快速划过 5 行 → 最终稳定在一张卡上，不残留多个
//   4. 移出列表 → 卡片在宽限期后消失（该关的时候要关）
//   5. 没装 git 的目录 → 顶栏不出现「找不到 git」这类报警（可选功能不报警）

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

const sandbox = fs.mkdtempSync(path.join(weaveRoot, 'shots', '.hover-timing-'))
const userData = path.join(sandbox, 'userdata')
const folder = path.join(sandbox, 'files')
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(folder, { recursive: true })
for (let i = 0; i < 8; i += 1) {
  fs.writeFileSync(path.join(folder, `note-${i + 1}.md`), `# 文件 ${i + 1}\n\n内容 ${i + 1}\n`)
}

const port = Number(process.env.WEAVE_ELECTRON_PORT) || 9541
const child = spawn(electronExe, [path.join(weaveRoot, 'electron', 'main.cjs'), `--remote-debugging-port=${port}`], {
  cwd: weaveRoot,
  stdio: 'ignore',
  env: (() => {
    const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
    delete env.ELECTRON_RUN_AS_NODE
    return env
  })(),
})

function killTree() {
  try {
    execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
  } catch {
    /* 已退出 */
  }
}

async function waitForDevtools(timeoutMs = 45000) {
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

try {
  const up = await waitForDevtools()
  check('预览时序：Electron 起来了', up)
  if (!up) throw new Error('devtools 没起来')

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
  check('预览时序：找到应用页面', Boolean(page))
  if (!page) throw new Error('没有页面')

  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)))

  await page.waitForTimeout(2200)
  const address = page.locator('.location__input').first()
  await address.click()
  await address.fill(folder)
  await address.press('Enter')
  await page.waitForTimeout(1500)

  const rows = await page.locator('.filerow').count()
  check('预览时序：列表里有 8 个文件', rows === 8, `${rows} 行`)

  const cardCount = () => page.locator('.hovercard').count()

  // ---- 1. 静止悬停：卡片必须稳定 ----
  const first = page.locator('.filerow').first()
  const box = await first.boundingBox()
  await page.mouse.move(box.x + 80, box.y + box.height / 2)
  await page.waitForTimeout(700)
  const steady = []
  for (let i = 0; i < 6; i += 1) {
    steady.push(await cardCount())
    await page.waitForTimeout(150)
  }
  check(
    '停在一行上：卡片稳定存在 900ms 不闪',
    steady.every((value) => value === 1),
    steady.join(','),
  )

  // ---- 2. 逐行下移：卡片全程不能消失 ----
  const boxes = []
  for (let i = 0; i < 5; i += 1) {
    const b = await page.locator('.filerow').nth(i).boundingBox()
    if (b) boxes.push(b)
  }
  const during = []
  for (const b of boxes) {
    await page.mouse.move(b.x + 80, b.y + b.height / 2)
    // 在 180ms 打开 / 220ms 关闭这两个时间点附近都采一次
    for (const delay of [120, 120, 120]) {
      await page.waitForTimeout(delay)
      during.push(await cardCount())
    }
  }
  check(
    '逐行下移：卡片全程没有消失（这是用户报的"一闪就没了"）',
    during.every((value) => value >= 1),
    during.join(','),
  )
  check('逐行下移：始终只有一张卡（不叠加）', (await cardCount()) === 1, String(await cardCount()))

  // ---- 3. 快速划过：最终要收敛到一张 ----
  for (const b of boxes) {
    await page.mouse.move(b.x + 80, b.y + b.height / 2)
    await page.waitForTimeout(40)
  }
  await page.waitForTimeout(700)
  check(
    '快速划过 5 行后：收敛到一张卡，不残留多张',
    (await cardCount()) === 1,
    String(await cardCount()),
  )

  // ---- 4. 移出列表：该关的时候要关 ----
  await page.mouse.move(10, 500)
  await page.waitForTimeout(900)
  check('移出列表后卡片会关闭（宽限期过后）', (await cardCount()) === 0, String(await cardCount()))

  // ---- 5. 没装 git 时顶栏不该报警 ----
  const gitBadge = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="titlebar-git"]')
    if (!el) return { present: false }
    return { present: true, state: el.getAttribute('data-git-state'), text: (el.textContent ?? '').trim() }
  })
  check(
    '没装 git / 不是仓库时顶栏不显示报警文字',
    !gitBadge.present || !/找不到 git|无 Git/.test(gitBadge.text),
    JSON.stringify(gitBadge),
  )

  check('预览时序：渲染层没有未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

  await browser.close().catch(() => {})
} catch (error) {
  check('验收脚本跑通（没有中途抛异常）', false, String(error?.message ?? error))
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
console.log(`\n${results.length - failed.length}/${results.length} hover timing checks passed`)
process.exit(failed.length ? 1 : 0)
