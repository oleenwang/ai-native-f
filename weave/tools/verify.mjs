// Verify the prototype renders and the spec's flows work.
//
// Drives the built prototype in the system Chrome and captures screenshots of
// the states the spec calls out.

import { chromium } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.join(dir, '..', 'shots')
fs.mkdirSync(outDir, { recursive: true })

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const URL = process.env.WEAVE_URL ?? 'http://127.0.0.1:5184/'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--disable-blink-features=AutomationControlled'],
})
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })

const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => {
  if (m.type() !== 'error') return
  const text = m.text()
  // Third-party pages loaded in a web pane are outside our control; only our
  // own application errors matter here.
  if (/Failed to load resource/i.test(text)) return
  errors.push(text)
})

await page.goto(URL, { waitUntil: 'networkidle' })
await page.waitForTimeout(600)

// F1 — nav tree and file list.
check('F1 nav tree renders', (await page.locator('.shell-item, .navtree__item').count()) > 0)
const rows = await page.locator('.filerow').count()
check('F1 file pane lists entries', rows > 0, `${rows} rows`)
await page.screenshot({ path: path.join(outDir, '01-files-dark.png') })

// F1b — tabs hold independent layouts.
check('F1b starts with one tab', (await page.locator('.titlebar__tab').count()) === 1)
await page.keyboard.press('Control+t')
await page.waitForTimeout(400)
check('F1b Ctrl+T opens a tab', (await page.locator('.titlebar__tab').count()) === 2)

// Give tab 2 a different location so the layouts are distinguishable.
await page.locator('.shell-item, .navtree__item', { hasText: '交付' }).first().click()
await page.waitForTimeout(300)
const tab2Path = await page.locator('.location__input').first().inputValue()

// Switch back to tab 1 and confirm it kept its own folder.
await page.locator('.titlebar__tab').first().click()
await page.waitForTimeout(300)
const tab1Path = await page.locator('.location__input').first().inputValue()
check('F1b tabs keep independent folders', tab1Path !== tab2Path, `${tab1Path.trim()} vs ${tab2Path.trim()}`)

// Close tab 2.
await page.locator('.titlebar__tab').last().click()
await page.waitForTimeout(200)
await page.keyboard.press('Control+w')
await page.waitForTimeout(300)
check('F1b Ctrl+W closes the tab', (await page.locator('.titlebar__tab').count()) === 1)

// F2 — a .url entry opens a website in the SAME pane.
await page.locator('.filerow', { hasText: '项目A' }).first().dblclick()
await page.waitForTimeout(400)
const urlRow = page.locator('.filerow', { hasText: 'example.url' }).first()
check('F2 .url entry present', (await urlRow.count()) > 0)

const panesBefore = await page.locator('.pane').count()
await urlRow.dblclick()
await page.waitForTimeout(900)
const panesAfter = await page.locator('.pane').count()
const webPanes = await page.locator('.webpane__frame, .webpane__placeholder').count()
check(
  'F2 website opens IN PLACE (same pane count)',
  panesBefore === panesAfter && webPanes > 0,
  `panes ${panesBefore}->${panesAfter}, web ${webPanes}`,
)
await page.screenshot({ path: path.join(outDir, '02-web-in-pane.png') })

// F3 — Ctrl+Tab restores the file view.
// 顶栏压成一行后，坐标 (30,60) 落在网页内容里，webview 会吞掉快捷键；
// 点地址栏也不行 —— 焦点在 input 里时 Ctrl+Tab 被浏览器当成焦点切换。
// 所以先把焦点从任何输入/嵌入内容里摘掉，再发快捷键。
await page.evaluate(() => {
  const active = document.activeElement
  if (active && typeof active.blur === 'function') active.blur()
})
await page.waitForTimeout(150)
await page.keyboard.press('Control+Tab')
await page.waitForTimeout(500)
check('F3 toggle back to files', (await page.locator('.filerow').count()) > 0)

// F4 — unified address bar. It is an always-editable input now, so there is no
// pencil to click first.
await page.locator('.location__input').first().click()
const input = page.locator('.location__input').first()
await input.fill('https://example.com/')
await input.press('Enter')
await page.waitForTimeout(700)
check('F4 address bar opens a URL', (await page.locator('.webpane__frame, .webpane__placeholder').count()) > 0)

// F5 — the address bar reflects the web location.
const webAddress = await page.locator('.location__input').first().inputValue()
check('F5 address bar shows the web location', webAddress.includes('example.com'), webAddress)

// F6 — split a pane and drag the splitter.
/* 按 aria-label 找按钮，不按文字。
 *
 * 原来按 `hasText: '⫽'` 找 —— 而 ⫽ 是个文字字形，已经被换成真正的 SVG 图标。
 * 这不是"测试要跟着改"，是**测试本来就选错了锚点**：文字字形会随字体、
 * 随图标方案变，aria-label 才是控件稳定的身份。 */
await page.locator('.pane__actions .iconbtn[aria-label="分栏"]').first().click()
await page.waitForTimeout(400)
const twoPanes = await page.locator('.pane').count()
check('F6 pane splits', twoPanes === 2, `${twoPanes} panes`)
check('F6 splitter present', (await page.locator('.splitter').count()) === 1)

const splitter = page.locator('.splitter').first()
const box = await splitter.boundingBox()
if (box) {
  const before = await page.locator('.pane').first().boundingBox()
  const cx = box.x + box.width / 2
  const cy = box.y + Math.min(200, box.height / 2)
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(cx - 150, cy, { steps: 10 })
  await page.mouse.up()
  await page.waitForTimeout(400)
  const after = await page.locator('.pane').first().boundingBox()
  check(
    'F6 splitter drag resizes panes',
    before && after ? Math.abs(after.width - before.width) > 20 : false,
    before && after ? `${Math.round(before.width)} -> ${Math.round(after.width)}` : 'no boxes',
  )

  // Drag back so the remaining screenshots show balanced panes.
  await page.mouse.move(cx - 150, cy)
  await page.mouse.down()
  await page.mouse.move(cx, cy, { steps: 6 })
  await page.mouse.up()
  await page.waitForTimeout(300)
} else {
  check('F6 splitter drag resizes panes', false, 'splitter has no box')
}
await page.screenshot({ path: path.join(outDir, '03-split.png') })

// F7 — assistant with tool cards and an artifact.
// Reset to a files pane first so the AI has to open the browser itself.
await page.locator('.pane__topbar button[aria-label*="切换到"]').first().click()
await page.waitForTimeout(400)

await page.locator('.assistant__input').fill('抓取 example.com 的套餐列表，存成 csv')
await page.locator('.assistant__send').click()
await page.waitForTimeout(5600)

const toolCards = await page.locator('.toolcard').count()
check('F7 assistant renders tool cards', toolCards > 0, `${toolCards} cards`)
check('F7 assistant renders artifact', (await page.locator('.artifact').count()) > 0)

// The requirement: the AI can drive the same browser the user sees.
const webDriven = await page.locator('.webpane__frame, .webpane__placeholder').count()
check('F7 AI drives the visible browser pane', webDriven > 0, `${webDriven} web pane(s)`)
await page.screenshot({ path: path.join(outDir, '04-assistant-tools.png') })

// F8 — cycle the assistant dock. The order is float -> bottom -> left -> right,
// so cycle until the target shape rather than assuming a click count.
const dockShape = () =>
  page.evaluate(() => {
    const el = document.querySelector('.assistant')
    if (!el) return 'none'
    if (el.classList.contains('assistant--float')) return 'float'
    if (el.classList.contains('assistant--left')) return 'left'
    if (el.classList.contains('assistant--right')) return 'right'
    return 'bottom'
  })

for (let attempt = 0; attempt < 5 && (await dockShape()) !== 'left'; attempt += 1) {
  await page.locator('.assistant__header .iconbtn').last().click()
  await page.waitForTimeout(350)
}
check('F8 assistant docks left', (await dockShape()) === 'left', await dockShape())
// While side-docked the detail bar yields space to the panes.
check('F8 detail bar yields to a side-docked assistant', (await page.locator('.detailbar').count()) === 0)
await page.screenshot({ path: path.join(outDir, '05-assistant-left.png') })

for (let attempt = 0; attempt < 5 && (await dockShape()) !== 'bottom'; attempt += 1) {
  await page.locator('.assistant__header .iconbtn').last().click()
  await page.waitForTimeout(350)
}
// The right-hand detail bar was removed on purpose (hover preview replaced it),
// so "back to bottom" is asserted on the dock shape itself.
check('F8 docking cycles back to bottom', (await dockShape()) === 'bottom', await dockShape())

// F9 — command palette.
await page.keyboard.press('Control+Shift+K')
await page.waitForTimeout(400)
check('F9 command palette lists actions', (await page.locator('.palette__row').count()) > 0)
await page.screenshot({ path: path.join(outDir, '06-command-palette.png') })
await page.keyboard.press('Escape')

// F10 — previews. The right-hand detail bar was removed on purpose (hover
// preview replaced it), so every preview assertion goes through the hover card.
await page.locator('.pane').first().click({ position: { x: 30, y: 60 } }).catch(() => {})
await page.locator('.filerow', { hasText: '项目A' }).first().click()
await page.waitForTimeout(300)
check(
  'F10 selecting a row marks it selected',
  (await page.locator('.filerow--selected').count()) > 0,
  `${await page.locator('.filerow--selected').count()} selected`,
)

/** Hover a row and return once the hover card has had time to mount. */
/** 悬停一行并等预览卡读出来。
 *
 * 卡片有 180ms 的意图延迟（避免划过就弹），之后还要读文件。
 *
 * 关键：**先把指针移到空白处，再悬停**。如果指针已经停在目标行上，
 * Playwright 的 hover() 移到同一点不会产生新的 mouseenter，卡片就永远不弹 ——
 * 之前的失败正是这个（断言时 DOM 里根本没有卡片，不是内容没渲染）。 */
const hoverRow = async (name) => {
  // 等够卡片的 220ms 关闭宽限期：否则上一张卡还没消失，读到的可能是它的状态。
  await page.mouse.move(10, 500)
  await page.waitForTimeout(400)
  await page.locator('.filerow', { hasText: name }).first().hover()
  await page.waitForTimeout(900)
}

// Walk into a folder holding a Markdown file and confirm the preview renders.
await page.locator('.filerow', { hasText: '项目A' }).first().dblclick()
await page.waitForTimeout(400)
await hoverRow('README.md')
check('F10 markdown preview renders headings', (await page.locator('.hovercard .preview__md h1').count()) > 0)
await page.mouse.move(10, 500)
await page.waitForTimeout(300)

// A document with inline marks and task list items.
await page.locator('.shell-item, .navtree__item', { hasText: '素材' }).first().click()
await page.waitForTimeout(300)
await page.locator('.filerow', { hasText: '品牌设计' }).first().dblclick()
await page.waitForTimeout(300)
await hoverRow('配色方案.md')
check('F10 markdown renders inline marks', (await page.locator('.hovercard .preview__md strong').count()) > 0)
check('F10 markdown renders checkboxes', (await page.locator('.hovercard .preview__checkbox').count()) > 0)
await page.screenshot({ path: path.join(outDir, '09-preview-markdown.png') })
await page.mouse.move(10, 500)
await page.waitForTimeout(300)

// Hover preview on an image in the same folder.
await hoverRow('logo.svg')
check('F10 hover preview appears', (await page.locator('.hovercard').count()) > 0)
await page.screenshot({ path: path.join(outDir, '10-hover-preview.png') })
await page.mouse.move(10, 500)
await page.waitForTimeout(300)

// CSV renders as a table.
await page.locator('.shell-item, .navtree__item', { hasText: '项目A' }).first().click()
await page.waitForTimeout(300)
await page.locator('.filerow', { hasText: 'data' }).first().dblclick()
await page.waitForTimeout(300)
await hoverRow('plans.csv')
const csvRows = await page.locator('.hovercard .preview__table tbody tr').count()
const csvCard = await page.locator('.hovercard').first().innerText()
// The hover card renders the table in compact mode, so it truncates the row
// list on purpose; assert a real table with real data rather than a row count
// that only the full-size preview used to satisfy.
check(
  'F10 csv preview renders a table',
  csvRows >= 4 && csvCard.includes('基础版'),
  `${csvRows} rows`,
)
await page.mouse.move(10, 500)
await page.waitForTimeout(300)

// Back to the root folder before the rename test.
// The address bar is an input now: navigate to the mock root by typing it.
await page.locator('.location__input').first().fill('C:/Users/demo/Weave')
await page.locator('.location__input').first().press('Enter')
await page.waitForTimeout(400)

// F11 — batch rename: permission gate, then live preview.
await page.locator('.filerow', { hasText: '项目A' }).first().click()
await page.locator('.filerow', { hasText: '交付' }).first().click({ modifiers: ['Control'] })
await page.keyboard.press('Control+Shift+K')
await page.waitForTimeout(300)
await page.locator('.palette__input').fill('重命名')
await page.waitForTimeout(250)
await page.locator('.palette__row').first().click()
await page.waitForTimeout(500)

// The rename action sits in the "move" risk class, so the permission gate
// asks first. Approve it.
const confirmShown = (await page.locator('.confirm').count()) > 0
check('F11 risky action asks for permission', confirmShown)
if (confirmShown) {
  await page.screenshot({ path: path.join(outDir, '07-confirm.png') })
  await page.locator('.confirm .iconbtn--accent').click()
  await page.waitForTimeout(500)
}

const renameOpen = (await page.locator('.palette').count()) > 0
check('F11 rename dialog opens after approval', renameOpen)
if (renameOpen) {
  await page.locator('.palette select').first().selectOption('number')
  await page.waitForTimeout(300)
  const previewText = await page.locator('.palette').first().innerText()
  check('F11 rename preview shows result', previewText.includes('→'))
  await page.screenshot({ path: path.join(outDir, '08-rename.png') })
  await page.locator('.palette .iconbtn--accent').last().click().catch(() => {})
  await page.waitForTimeout(300)
}

// F12 — quick access mixes folders and websites.
// The sidebar was rewritten in task-20 (shell-sidebar); accept both roots.
const navText = await page.locator('.shell-sidebar, .navtree').first().innerText()
check('F12 quick access mixes folders and web', navText.includes('Example') && navText.includes('项目A'))

// F13 — drag and drop. Runs last because it mutates the in-memory file tree.
await page.locator('.shell-item, .navtree__item', { hasText: 'Weave' }).first().click().catch(() => {})
// The address bar is an input now: navigate to the mock root by typing it.
await page.locator('.location__input').first().fill('C:/Users/demo/Weave')
await page.locator('.location__input').first().press('Enter')
await page.waitForTimeout(400)

const dndBefore = await page.locator('.filerow').count()
await page.evaluate(() => {
  // The first pane may be a web pane; drop onto the pane that shows files.
  const row = document.querySelector('.filerow')
  const pane = row?.closest('.pane__body')
  if (!pane) return
  const dt = new DataTransfer()
  dt.setData('text/uri-list', 'https://newsite.example/landing')
  dt.setData('text/plain', 'https://newsite.example/landing')
  pane.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
  pane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
})
await page.waitForTimeout(600)
const dndAfter = await page.locator('.filerow').count()
const urlCreated = await page.locator('.filerow', { hasText: 'newsite.example.url' }).count()
check(
  'F13 dropped link becomes a .url entry',
  dndAfter > dndBefore && urlCreated > 0,
  `${dndBefore} -> ${dndAfter}`,
)
await page.screenshot({ path: path.join(outDir, '11-dnd-create-url.png') })

// Drag a file onto a folder row to move it.
const movable = page.locator('.filerow', { hasText: '临时.txt' }).first()
if ((await movable.count()) > 0) {
  await movable.dragTo(page.locator('.filerow', { hasText: '交付' }).first())
  await page.waitForTimeout(700)
  const stillInRoot = await page.locator('.filerow', { hasText: '临时.txt' }).count()
  check('F13 dragging a file onto a folder moves it', stillInRoot === 0)
}

// Theme.
await page.locator('.titlebar .iconbtn').last().click()
await page.waitForTimeout(400)
check('theme toggles to light', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'light')
await page.screenshot({ path: path.join(outDir, '08-light-theme.png') })

check('no console/page errors', errors.length === 0, errors.slice(0, 3).join(' | '))

await browser.close()

const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} checks passed`)
fs.writeFileSync(
  path.join(outDir, 'report.json'),
  JSON.stringify({ url: URL, results, errors, at: new Date().toISOString() }, null, 2),
)
process.exit(passed === results.length ? 0 : 1)
