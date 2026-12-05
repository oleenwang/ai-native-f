// 临时功能验收（Playwright + 系统 Chrome）：虚拟滚动、键盘、选择语义、空态、五视图。
// 临时文件，跑完删除。
import { chromium } from 'playwright-core'
import fs from 'node:fs'

const root = 'D:/work/ai-native-f'
const tokens = fs.readFileSync(`${root}/weave/src/styles/tokens.css`, 'utf8')
const appCss = fs.readFileSync(`${root}/weave/src/styles/app.css`, 'utf8')

const html = `<!doctype html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8" />
<style>${tokens}</style><style>${appCss}</style>
<style>
  html, body { margin: 0; height: 100%; background: var(--wg-bg); color: var(--wg-text); font-family: var(--wg-font-sans); }
  #root, .shell { height: 100%; display: flex; flex-direction: column; }
  .bar { display: flex; gap: 6px; padding: 6px 8px; border-bottom: 1px solid var(--wg-border); align-items: center; }
  .bar button { background: var(--wg-bg-raised); color: var(--wg-text); border: 1px solid var(--wg-border); border-radius: var(--wg-radius-sm); padding: 2px 8px; font-size: 12px; }
  .bar .sep { width: 1px; height: 16px; background: var(--wg-border); margin: 0 4px; }
  .pane { flex: 1; min-height: 0; display: flex; flex-direction: column; }
</style></head>
<body><div id="root"></div><script src="./views-app.js"></script></body></html>`

fs.writeFileSync(`${root}/tmp/views-app.html`, html, 'utf8')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`)
}

const browser = await chromium.launch({
  executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  headless: true,
})
const page = await browser.newPage({ viewport: { width: 720, height: 480 } })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text())
})

await page.goto('file:///D:/work/ai-native-f/tmp/views-app.html', { waitUntil: 'load' })
await page.waitForSelector('[role="listbox"]')

const state = () => page.evaluate(() => window.__STATE)
const optionCount = () => page.locator('[role="option"]').count()
const optionByText = (text) => page.locator('[role="option"]').filter({ hasText: text }).first()
const listbox = page.locator('[role="listbox"]')
const inDom = (path) =>
  page.evaluate(
    (target) =>
      Array.from(document.querySelectorAll('[data-file-path]')).some(
        (el) => el.getAttribute('data-file-path') === target,
      ),
    path,
  )

// ---- 1. 详细视图虚拟滚动（500 条） ----------------------------------
const initialRows = await optionCount()
const spacerHeight = await page
  .locator('[data-view="detail"] .filelist')
  .evaluate((el) => el.style.height)
check('detail 虚拟滚动：只渲染窗口行', initialRows < 60, `${initialRows} 行 / 共 500`)
check('detail 虚拟滚动：占位高度 = 500 × 26px', spacerHeight === '13000px', spacerHeight)

// ---- 2. 键盘上下选择 + Enter 打开 ------------------------------------
await listbox.focus()
await page.keyboard.press('ArrowDown')
let s = await state()
check('键盘 ArrowDown：选中第一项', s.selected.length === 1 && s.selected[0].endsWith('条目-0.txt'), JSON.stringify(s.selected))
await page.keyboard.press('ArrowDown')
await page.keyboard.press('ArrowDown')
s = await state()
check('键盘 ArrowDown：连续移动', s.selected.length === 1 && s.selected[0].endsWith('条目-2.txt'), JSON.stringify(s.selected))
await page.keyboard.press('ArrowUp')
s = await state()
check('键盘 ArrowUp：回退', s.selected[0].endsWith('条目-1.txt'), JSON.stringify(s.selected))
await page.keyboard.press('Enter')
s = await state()
check('键盘 Enter：打开选中项', s.opened.length === 1 && s.opened[0].endsWith('条目-1.txt'), JSON.stringify(s.opened))

for (let i = 0; i < 40; i += 1) await page.keyboard.press('ArrowDown')
await page.waitForTimeout(150)
s = await state()
const translate = await page
  .locator('[data-view="detail"] .filelist > div')
  .evaluate((el) => el.style.transform)
check('键盘走到窗口外：选中行仍被渲染', await inDom(s.selected[0]), `selected=${s.selected[0]}`)
check(
  '虚拟滚动：窗口跟随选择下移',
  /translateY\((\d+)px\)/.test(translate) && Number(/translateY\((\d+)px\)/.exec(translate)[1]) > 0,
  translate,
)

// ---- 3. 选择语义（图标视图 500 条全在 DOM） --------------------------
await page.locator('[data-mode="icons"]').click()
await page.waitForTimeout(150)
check(
  'icons：500 条 + 内联 SVG 图标',
  (await optionCount()) === 500 && (await page.locator('[role="listbox"] svg').count()) > 0,
  `${await optionCount()} 行`,
)

await optionByText('条目-045.txt').click()
await optionByText('条目-046.txt').click({ modifiers: ['Control'] })
s = await state()
check('点击 Ctrl：追加选择（additive=true）', s.selected.length === 2, JSON.stringify(s.selected))
await optionByText('条目-047.txt').click()
s = await state()
check('点击：普通点击替换选择', s.selected.length === 1 && s.selected[0].endsWith('条目-47.txt'), JSON.stringify(s.selected))

// ---- 4. 其余视图：切换、图标、键盘 ----------------------------------
for (const mode of ['list', 'content', 'wall']) {
  await page.locator(`[data-mode="${mode}"]`).click()
  await page.waitForTimeout(150)
  const count = await optionCount()
  const svgs = await page.locator('[role="listbox"] svg').count()
  await listbox.focus()
  await page.keyboard.press('ArrowDown')
  const after = await state()
  check(`视图 ${mode}：渲染 + 内联 SVG 图标`, count === 500 && svgs > 0, `${count} 行, ${svgs} 个 svg`)
  check(`视图 ${mode}：键盘可选`, after.selected.length === 1 && after.mode === mode, JSON.stringify(after.selected))
}

// ---- 5. 空目录占位 --------------------------------------------------
for (const mode of ['detail', 'icons', 'list', 'content', 'wall']) {
  await page.locator(`[data-mode="${mode}"]`).click()
  await page.locator('[data-load="empty"]').click()
  await page.waitForTimeout(120)
  const text = (await page.locator('[role="listbox"]').innerText()).trim()
  check(`视图 ${mode}：空目录占位`, /空目录/.test(text) && (await optionCount()) === 0, text.replace(/\s+/g, ' ').slice(0, 30))
}

check('无页面 / 控制台错误', errors.length === 0, errors.join(' | ').slice(0, 200))

await browser.close()
const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)
