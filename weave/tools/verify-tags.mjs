// Verify the tag system and the staging area in the browser prototype.
//
//   node tools/verify-tags.mjs                  build, serve, run
//   WEAVE_URL=http://127.0.0.1:5184/ node tools/verify-tags.mjs    reuse a server
//
// The acceptance list for M5 is interaction-shaped, so this drives the built
// prototype in the system Chrome: right-click a file -> tag it -> the sidebar
// counter moves; reload -> the label is still there; drop a file on the staging
// box -> the badge moves; open the panel -> remove -> the badge moves back.
//
// Prints N/M and exits non-zero on any failure.

import { chromium } from 'playwright-core'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer, projectRoot } from './static-server.mjs'

const dir = path.dirname(fileURLToPath(import.meta.url))
const NODE = process.execPath
const VITE = path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js')
const CHROME = process.env.WEAVE_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', cwd: projectRoot })
    child.on('exit', (code) => resolve(code ?? 1))
    child.on('error', (error) => {
      console.error(`failed to start ${command}: ${error.message}`)
      resolve(1)
    })
  })
}

let server = null
let browser = null

async function main() {
  let url = process.env.WEAVE_URL

  if (!url) {
    console.log('── 1/2  build ──────────────────────────────────')
    if (!fs.existsSync(VITE)) {
      console.error('vite is not installed. Run: node tools/install-deps.mjs')
      process.exit(1)
    }
    if ((await run(NODE, [VITE, 'build'])) !== 0) {
      console.error('build failed')
      process.exit(1)
    }
    console.log('\n── 2/2  verify ─────────────────────────────────')
    server = await startServer({ port: 0 })
    url = server.url
    console.log(`serving ${url}`)
  }

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-blink-features=AutomationControlled'],
  })
  // A fresh context: localStorage starts empty, so the defaults are exercised.
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()

  const errors = []
  page.on('pageerror', (error) => errors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (/Failed to load resource/i.test(text)) return
    errors.push(text)
  })

  await page.goto(url, { waitUntil: 'networkidle' })
  await page.waitForTimeout(600)

  const tagItem = (name) => page.locator('.shell-item').filter({ hasText: name }).first()
  const tagCount = async (name) => (await tagItem(name).locator('.shell-item__count').innerText()).trim()

  /* ---- 1. the sidebar group is backed by real data --------------------- */

  const tagGroupTitle = page.locator('.shell-sgroup__title', { hasText: '标签' })
  check('侧栏有「标签」分组', (await tagGroupTitle.count()) === 1)
  check('标签分组列出默认标签', (await page.locator('.shell-sgroup .shell-item').filter({ hasText: '重要' }).count()) > 0)
  check('未使用标签的计数是 0', (await tagCount('重要')) === '0', `count=${await tagCount('重要')}`)

  /* ---- 2. right-click a file and tag it -------------------------------- */

  await page.locator('.shell-item').filter({ hasText: '项目A' }).first().click()
  await page.waitForTimeout(500)

  const readme = page.locator('.filerow', { hasText: 'README.md' }).first()
  check('测试文件 README.md 可见', (await readme.count()) === 1)

  await readme.click({ button: 'right' })
  await page.waitForTimeout(250)
  check('右键菜单打开', (await page.locator('.contextmenu').count()) === 1)
  check('右键菜单含「打标签…」', (await page.locator('.contextmenu__row', { hasText: '打标签' }).count()) === 1)
  check('右键菜单含「加入暂存区」', (await page.locator('.contextmenu__row', { hasText: '加入暂存区' }).count()) === 1)

  await page.locator('.contextmenu__row', { hasText: '打标签' }).click()
  await page.waitForTimeout(250)
  check('标签面板打开', (await page.locator('[data-testid="tagpicker"]').count()) === 1)

  await page.locator('[data-testid="tagpicker"] [data-tag-name="重要"]').click()
  await page.waitForTimeout(350)
  check('打标签后侧栏计数 +1', (await tagCount('重要')) === '1', `count=${await tagCount('重要')}`)

  const rowTags = await readme.locator('[data-testid="row-tag"]').count()
  check('文件行显示标签点', rowTags === 1, `${rowTags} dots`)

  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  check('Esc 关闭标签面板', (await page.locator('[data-testid="tagpicker"]').count()) === 0)

  /* ---- 3. reload keeps the label (persistence) ------------------------- */

  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForTimeout(800)

  check('刷新后标签仍在（持久化）', (await tagCount('重要')) === '1', `count=${await tagCount('重要')}`)

  const stored = await page.evaluate(() => {
    const raw = localStorage.getItem('weave.tags.v1')
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      return {
        version: parsed?.version,
        tags: parsed?.data?.tags?.length ?? 0,
        assignments: Object.keys(parsed?.data?.assignments ?? {}).length,
      }
    } catch {
      return null
    }
  })
  check(
    'storage key weave.tags.v1 带版本 1 与映射',
    stored?.version === 1 && stored.tags >= 3 && stored.assignments === 1,
    JSON.stringify(stored),
  )

  /* ---- 4. drag a file onto the staging box ----------------------------- */

  const listed = page.locator('.filerow', { hasText: 'README.md' }).first()
  if ((await listed.count()) === 0) {
    // The restored tab may land elsewhere; go back to the folder holding it.
    await page.locator('.shell-item').filter({ hasText: '项目A' }).first().click()
    await page.waitForTimeout(500)
  }
  await page.locator('.filerow', { hasText: 'README.md' }).first().dragTo(page.locator('.shell-staging').first())
  await page.waitForTimeout(500)
  const badge = page.locator('[data-testid="staging-count"]')
  const badgeText = (await badge.count()) > 0 ? (await badge.first().innerText()).trim() : '0'
  check('拖文件到暂存区 → 角标 +1', badgeText === '1', `badge=${badgeText}`)

  /* ---- 5. open the panel, inspect, remove ------------------------------ */

  await page.locator('[data-testid="staging-open"]').click()
  await page.waitForTimeout(300)
  check('点击暂存区展开面板', (await page.locator('[data-testid="staging-panel"]').count()) === 1)
  check('面板显示 1 个条目', (await page.locator('[data-testid="staging-item"]').count()) === 1)
  check(
    '条目显示加入时的操作语义',
    (await page.locator('[data-testid="staging-item"]').first().innerText()).includes('复制'),
  )

  await page.locator('[data-testid="staging-remove"]').first().click()
  await page.waitForTimeout(300)
  check('移除后条目消失', (await page.locator('[data-testid="staging-item"]').count()) === 0)
  check('移除后角标消失', (await page.locator('[data-testid="staging-count"]').count()) === 0)

  await page.locator('[data-testid="staging-close"]').click()
  await page.waitForTimeout(200)
  check('面板可收起', (await page.locator('[data-testid="staging-panel"]').count()) === 0)

  /* ---- 6. clicking a tag filters the active pane ----------------------- */

  await page.locator('.shell-item').filter({ hasText: '重要' }).first().click()
  await page.waitForTimeout(700)
  check(
    '点击标签触发过滤（query 前缀 tag:）',
    (await page.locator('[data-testid="location-search-state"]').count()) === 1,
  )
  const filtered = await page.locator('.filerow__name').allTextContents()
  check('过滤结果包含打了标签的文件', filtered.includes('README.md'), filtered.join(','))

  /* ---- 7. a brand-new label is persisted too --------------------------- */

  await page.locator('.filerow').first().click({ button: 'right' })
  await page.waitForTimeout(250)
  await page.locator('.contextmenu__row', { hasText: '打标签' }).click()
  await page.waitForTimeout(250)
  await page.locator('[data-testid="tagpicker-input"]').fill('客户')
  await page.locator('[data-testid="tagpicker-create"]').click()
  await page.waitForTimeout(350)
  check('新建标签出现在侧栏', (await page.locator('.shell-sgroup .shell-item').filter({ hasText: '客户' }).count()) > 0)
  check('新标签被持久化', (await page.evaluate(() => localStorage.getItem('weave.tags.v1') ?? '')).includes('客户'))
  await page.keyboard.press('Escape')

  /* ---- 8. no runtime errors -------------------------------------------- */

  check('无控制台/页面错误', errors.length === 0, errors.slice(0, 3).join(' | '))

  await context.close()
}

try {
  await main()
} catch (error) {
  check('脚本执行未抛异常', false, String(error?.message ?? error))
} finally {
  if (browser) await browser.close().catch(() => {})
  if (server) await server.close().catch(() => {})
}

const passed = results.filter((result) => result.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
process.exit(passed === results.length && results.length > 0 ? 0 : 1)
