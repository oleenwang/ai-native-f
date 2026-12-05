// 涓存椂鍔熻兘楠屾敹锛圥laywright + 绯荤粺 Chrome锛夛細閿洏瀵艰埅銆佽櫄鎷熸粴鍔ㄣ€侀€夋嫨璇箟銆佺┖鎬併€佷簲涓鍥俱€?// 浣嶄簬 weave/ 鐨勪复鏃舵枃浠讹紝璺戝畬鍒犻櫎銆?import { chromium } from 'playwright-core'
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

// ---- 1. 璇︾粏瑙嗗浘鍙覆鏌撶獥鍙ｏ紙500 鏉★級 ---------------------------------
const initialRows = await optionCount()
const spacerHeight = await page
  .locator('[data-view="detail"] .filelist')
  .evaluate((el) => el.style.height)
check('铏氭嫙婊氬姩锛氬彧娓叉煋绐楀彛琛?, initialRows < 60, `${initialRows} 琛?/ 鍏?500`)
check('铏氭嫙婊氬姩锛氬崰浣嶉珮搴?= 琛屾暟 脳 琛岄珮', spacerHeight === '13000px', spacerHeight)

// ---- 2. 閿洏涓婁笅閫夋嫨 + Enter 鎵撳紑 ------------------------------------
await listbox.focus()
await page.keyboard.press('ArrowDown')
let s = await state()
check('閿洏锛欰rrowDown 閫変腑绗竴椤?, s.selected.length === 1 && s.selected[0].endsWith('鏉＄洰-0.txt'), JSON.stringify(s.selected))
await page.keyboard.press('ArrowDown')
await page.keyboard.press('ArrowDown')
s = await state()
check('閿洏锛氳繛缁?ArrowDown 绉诲姩閫夋嫨', s.selected.length === 1 && s.selected[0].endsWith('鏉＄洰-2.txt'), JSON.stringify(s.selected))
await page.keyboard.press('ArrowUp')
s = await state()
check('閿洏锛欰rrowUp 鍥為€€', s.selected[0].endsWith('鏉＄洰-1.txt'), JSON.stringify(s.selected))
await page.keyboard.press('Enter')
s = await state()
check('閿洏锛欵nter 鎵撳紑褰撳墠閫変腑', s.opened.length === 1 && s.opened[0].endsWith('鏉＄洰-1.txt'), JSON.stringify(s.opened))

// 閿洏璧板埌绐楀彛澶栨椂绐楀彛瑕佽窡鐫€婊氾紝閫変腑鐨勮蹇呴』鍦?DOM 閲?for (let i = 0; i < 40; i += 1) await page.keyboard.press('ArrowDown')
await page.waitForTimeout(120)
s = await state()
const translate = await page
  .locator('[data-view="detail"] .filelist > div')
  .evaluate((el) => el.style.transform)
check('閿洏锛氱Щ鍑虹獥鍙ｅ悗閫変腑琛屼粛琚覆鏌?, await inDom(s.selected[0]), `selected=${s.selected[0]}`)
check('铏氭嫙婊氬姩锛氱獥鍙ｈ窡闅忛€夋嫨涓嬬Щ', /translateY\((\d+)px\)/.test(translate) && Number(/translateY\((\d+)px\)/.exec(translate)[1]) > 0, translate)

// ---- 3. 閫夋嫨璇箟锛堝湪鍥炬爣瑙嗗浘閲屾祴锛?00 鏉￠兘鍦?DOM 涓級 -----------------
await page.locator('[data-mode="icons"]').click()
await page.waitForTimeout(150)
const iconsRows = await optionCount()
const iconsSvgs = await page.locator('[role="listbox"] svg').count()
check('鍥炬爣瑙嗗浘锛?00 鏉?+ 鍐呰仈 SVG 鍥炬爣', iconsRows === 500 && iconsSvgs > 0, `${iconsRows} 琛? ${iconsSvgs} 涓?svg`)

await optionByText('鏉＄洰-45.txt').click()
await optionByText('鏉＄洰-46.txt').click({ modifiers: ['Control'] })
s = await state()
check('鐐瑰嚮锛欳trl 鐐瑰嚮杩藉姞閫夋嫨锛坅dditive=true锛?, s.selected.length === 2, JSON.stringify(s.selected))
await optionByText('鏉＄洰-47.txt').click()
s = await state()
check('鐐瑰嚮锛氭櫘閫氱偣鍑绘浛鎹㈤€夋嫨', s.selected.length === 1 && s.selected[0].endsWith('鏉＄洰-47.txt'), JSON.stringify(s.selected))

// ---- 4. 鍏朵綑瑙嗗浘锛氶兘鑳藉垏銆侀兘鏈夊浘鏍囥€侀兘鏀寔閿洏 ------------------------
for (const mode of ['list', 'content', 'wall']) {
  await page.locator(`[data-mode="${mode}"]`).click()
  await page.waitForTimeout(150)
  const count = await optionCount()
  const svgs = await page.locator('[role="listbox"] svg').count()
  await listbox.focus()
  await page.keyboard.press('ArrowDown')
  const after = await state()
  check(`瑙嗗浘 ${mode}锛氭覆鏌?+ 鍐呰仈 SVG 鍥炬爣`, count === 500 && svgs > 0, `${count} 琛? ${svgs} 涓?svg`)
  check(`瑙嗗浘 ${mode}锛氶敭鐩樺彲閫塦, after.selected.length === 1 && after.mode === mode, JSON.stringify(after.selected))
}

// ---- 5. 绌虹洰褰曞崰浣?--------------------------------------------------
for (const mode of ['detail', 'icons', 'list', 'content', 'wall']) {
  await page.locator(`[data-mode="${mode}"]`).click()
  await page.locator('[data-load="empty"]').click()
  await page.waitForTimeout(120)
  const text = (await page.locator('[role="listbox"]').innerText()).trim()
  check(`瑙嗗浘 ${mode}锛氱┖鐩綍鍗犱綅`, /绌虹洰褰?.test(text) && (await optionCount()) === 0, text.replace(/\s+/g, ' ').slice(0, 40))
}

check('鏃犻〉闈?鎺у埗鍙伴敊璇?, errors.length === 0, errors.join(' | ').slice(0, 200))

await browser.close()

const passed = results.filter((r) => r.ok).length
console.log(`\n${passed}/${results.length} 閫氳繃`)
process.exit(passed === results.length ? 0 : 1)

