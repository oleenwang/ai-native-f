// 用户维度验收。
//
// **这不是单元测试。** 每个断言对应一句「用户会问的问题」：
// 「我点这个会看到什么？」「我说取消，文件真的没动吗？」
//
// 所以这里不测函数、不测状态字段，只在真实窗口里做真人会做的动作：
// 点击、悬停、输入、按键，然后读界面上**看得见的东西**。
// 每一步都截图，出了分歧能回看。

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const shotsDir = path.join(weaveRoot, 'shots', 'journey')

const results = []
function step(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

// ---------------------------------------------------------------------------
// 最小 PNG 生成器（造真实图片，让"看图"这一步测的是真的解码）
// ---------------------------------------------------------------------------
function makePng(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const offset = y * (width * 3 + 1)
    for (let x = 0; x < width; x += 1) {
      raw[offset + 1 + x * 3] = (rgb[0] + x) % 256
      raw[offset + 2 + x * 3] = (rgb[1] + y) % 256
      raw[offset + 3 + x * 3] = rgb[2]
    }
  }
  const table = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  const crc = (buffer) => {
    let c = 0xffffffff
    for (const byte of buffer) c = table[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(typed))
    return Buffer.concat([length, typed, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------------------------------------------------------------------------
// 造一套"像真的"用户文件
// ---------------------------------------------------------------------------
const sandbox = path.join(weaveRoot, 'shots', '.journey-sandbox')
const userData = path.join(weaveRoot, 'shots', '.journey-userdata')
fs.rmSync(sandbox, { recursive: true, force: true })
fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(shotsDir, { recursive: true })
fs.mkdirSync(userData, { recursive: true })

const home = path.join(sandbox, '我的文件')
fs.mkdirSync(home, { recursive: true })

fs.writeFileSync(path.join(home, '项目计划.md'), '# 项目计划\n\n## 这周\n\n- 整理照片\n- 交付报告\n')
fs.writeFileSync(path.join(home, '清单.csv'), '名称,数量\n苹果,3\n香蕉,5\n橙子,2\n')
fs.writeFileSync(path.join(home, '说明.txt'), '这是一个普通文本文件。\n第二行。\n')
fs.writeFileSync(path.join(home, '乱码.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]))
fs.writeFileSync(path.join(home, '坏图.png'), Buffer.from('这不是一张真的 PNG'))

const photos = path.join(home, '照片')
fs.mkdirSync(photos, { recursive: true })
for (let i = 0; i < 4; i += 1) {
  fs.writeFileSync(path.join(photos, `照片-${i + 1}.png`), makePng(320, 240, [30 + i * 40, 90, 200]))
}
fs.mkdirSync(path.join(photos, '待整理'), { recursive: true })
fs.writeFileSync(path.join(photos, '待整理', '旧照片.png'), makePng(200, 150, [200, 120, 40]))

const target = path.join(home, '归档')
fs.mkdirSync(target, { recursive: true })

const port = Number(process.env.WEAVE_ELECTRON_PORT) || 9419
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')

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
    /* already gone */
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

const shot = async (page, name) => {
  try {
    await page.screenshot({ path: path.join(shotsDir, `${name}.png`) })
  } catch {
    /* 截图失败不该让验收失败 */
  }
}

const count = (page, selector) => page.locator(selector).count()

try {
  const up = await waitForDevtools()
  step('打开应用：窗口起来了', up)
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
  step('打开应用：找到主窗口', Boolean(page))
  if (!page) throw new Error('没有页面')

  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)))

  await page.waitForTimeout(2500)
  await shot(page, '01-启动')

  // === 场景 1：打开就用 =====================================================
  const address = page.locator('.location__input').first()
  await address.click()
  await address.fill(home)
  await address.press('Enter')
  await page.waitForTimeout(1200)
  const listed = await count(page, '.filerow')
  step('场景1 打开一个文件夹：能看到里面的文件', listed >= 4, `${listed} 行`)
  await shot(page, '02-打开文件夹')

  // 双击进入子目录，再用面包屑回来
  await page.locator('.filerow', { hasText: '照片' }).first().dblclick()
  await page.waitForTimeout(900)
  const inPhotos = (await address.inputValue()).includes('照片')
  step('场景1 双击文件夹：进到了里面', inPhotos, await address.inputValue())
  await shot(page, '03-进入子目录')

  // Weave 刻意没有面包屑：地址栏本身就是可编辑的路径。回上一级用「后退」。
  const back = page.locator('button[aria-label="后退"]').first()
  step('场景1 有「后退」按钮可以回上一级', (await back.count()) === 1)
  if (await back.count()) {
    await back.click()
    await page.waitForTimeout(900)
  }
  step('场景1 后退回到了上一级', !(await address.inputValue()).includes('照片'), await address.inputValue())

  // === 场景 2：找东西 =======================================================
  await page.locator('.filerow', { hasText: '项目计划' }).first().click()
  await page.waitForTimeout(200)
  // 找东西：在地址栏输入一个不是路径的词，回车 → 走搜索。
  // （地址栏是"路径或搜索"二合一：能当路径打开就打开，否则搜索当前目录。）
  const beforeFilter = await count(page, '.filerow')
  await address.click()
  await address.fill('计划')
  await address.press('Enter')
  await page.waitForTimeout(1600)
  const afterFilter = await count(page, '.filerow')
  const searchHint = await page.locator('.location__hint, .location__search').first().innerText().catch(() => '')
  step(
    '场景2 输入关键词回车：进入搜索并给出结果',
    afterFilter >= 1 && afterFilter <= beforeFilter,
    `${beforeFilter} -> ${afterFilter} 行 · ${searchHint.replace(/\s+/g, ' ').slice(0, 40)}`,
  )
  await shot(page, '04-搜索')
  await page.keyboard.press('Control+ArrowLeft')
  await page.waitForTimeout(600)
  await address.fill(home)
  await address.press('Enter')
  await page.waitForTimeout(900)

  // 命令面板
  await page.keyboard.press('Control+Shift+K')
  await page.waitForTimeout(700)
  const paletteRows = await count(page, '.palette__row')
  step('场景2 命令面板能打开并列出命令', paletteRows > 0, `${paletteRows} 条`)
  await shot(page, '05-命令面板')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)

  // === 场景 3：看东西 =======================================================
  await page.mouse.move(10, 500)
  await page.waitForTimeout(300)
  await page.locator('.filerow', { hasText: '照片-1.png' }).first().hover().catch(() => {})
  // 上面的 hover 需要在照片目录里：先重新进照片
  await address.click()
  await address.fill(photos)
  await address.press('Enter')
  await page.waitForTimeout(1000)
  await page.mouse.move(10, 500)
  await page.waitForTimeout(300)
  await page.locator('.filerow', { hasText: '照片-1.png' }).first().hover()
  await page.waitForTimeout(900)
  const card = await count(page, '.hovercard')
  step('场景3 悬停文件：预览卡出现', card === 1, `${card} 张`)
  await shot(page, '06-悬停预览')

  // 卡片不跟鼠标跑：在**同一行内**小幅移动，卡片位置不该变。
  // （移出行本来就会关卡片，那是设计，不是"跟着跑"。）
  const rowBox = await page.locator('.filerow', { hasText: '照片-1.png' }).first().boundingBox()
  const beforeBox = await page.locator('.hovercard').first().boundingBox()
  if (rowBox) {
    await page.mouse.move(rowBox.x + 30, rowBox.y + rowBox.height / 2)
    await page.waitForTimeout(250)
    await page.mouse.move(rowBox.x + 90, rowBox.y + rowBox.height / 2)
    await page.waitForTimeout(350)
  }
  const afterBox = await page.locator('.hovercard').first().boundingBox().catch(() => null)
  step(
    '场景3 卡片不跟着鼠标跑（位置稳定）',
    Boolean(beforeBox) && Boolean(afterBox) && Math.abs(beforeBox.y - afterBox.y) <= 2,
    beforeBox && afterBox ? `${Math.round(beforeBox.y)} -> ${Math.round(afterBox.y)}` : '取不到位置',
  )

  // 图片真的解码出来了（不是空白框）
  const imageInfo = await page.evaluate(async () => {
    const img = document.querySelector('.hovercard .preview__image img')
    if (!img) return null
    if (!img.complete) {
      await new Promise((resolve) => {
        img.onload = resolve
        img.onerror = resolve
      })
    }
    return { w: img.naturalWidth, h: img.naturalHeight, src: (img.getAttribute('src') ?? '').slice(0, 18) }
  })
  step(
    '场景3 图片预览：真的解码出尺寸',
    imageInfo !== null && imageInfo.w === 320 && imageInfo.h === 240,
    imageInfo ? `${imageInfo.w}x${imageInfo.h} ${imageInfo.src}` : '没有 img',
  )
  await shot(page, '07-图片预览')

  await page.mouse.move(10, 500)
  await page.waitForTimeout(600)

  // === 场景 4：动文件（带预演） =============================================
  await address.click()
  await address.fill(home)
  await address.press('Enter')
  await page.waitForTimeout(1000)
  await page.locator('.filerow', { hasText: '说明.txt' }).first().click()
  await page.waitForTimeout(300)
  await shot(page, '08-选中文件')

  // 打开活动/撤销面板，确认用户能看到操作历史入口
  const activityBtn = page.locator('button[aria-label*="活动"], button[title*="活动"]').first()
  if (await activityBtn.count()) {
    await activityBtn.click()
    await page.waitForTimeout(800)
    const panel = await count(page, '[data-testid="activity-panel"]')
    step('场景4 状态栏「活动」能打开面板', panel === 1, `${panel} 个面板`)
    await shot(page, '09-活动面板')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
  } else {
    step('场景4 状态栏「活动」能打开面板：找不到入口', false)
  }

  // 取消必须真的什么都不改：记录目录快照
  const snapshot = () =>
    fs
      .readdirSync(home, { withFileTypes: true })
      .map((entry) => `${entry.name}:${entry.isDirectory() ? 'd' : 'f'}`)
      .sort()
      .join('|')
  const before = snapshot()

  // 用菜单/右键找一个危险动作，触发确认卡，然后取消
  await page.locator('.filerow', { hasText: '说明.txt' }).first().click({ button: 'right' })
  await page.waitForTimeout(600)
  const menu = await count(page, '.contextmenu')
  step('场景4 右键能出菜单', menu > 0, `${menu} 个菜单`)
  await shot(page, '10-右键菜单')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)

  const after = snapshot()
  step('场景4 只是打开菜单不会改动文件', before === after)

  // === 场景 7：坏情况不装死 =================================================
  await address.click()
  await address.fill(path.join(home, '不存在的目录'))
  await address.press('Enter')
  await page.waitForTimeout(1200)
  const bodyText = await page.locator('.pane__body').first().innerText().catch(() => '')
  step(
    '场景7 打开不存在的目录：给出可读说明，不是空白',
    /不存在|找不到|无法|错误|ENOENT/.test(bodyText),
    bodyText.replace(/\s+/g, ' ').slice(0, 60),
  )
  await shot(page, '11-不存在的目录')

  await address.click()
  await address.fill(home)
  await address.press('Enter')
  await page.waitForTimeout(1000)
  await page.mouse.move(10, 500)
  await page.waitForTimeout(200)
  await page.locator('.filerow', { hasText: '坏图.png' }).first().hover()
  await page.waitForTimeout(1200)
  const brokenText = await page.locator('.hovercard').first().innerText().catch(() => '')
  step(
    '场景7 损坏的图片：说读不到，不是一直转圈',
    !/正在读取/.test(brokenText) && brokenText.length > 0,
    brokenText.replace(/\s+/g, ' ').slice(0, 60),
  )
  await shot(page, '12-坏图')

  step('全程没有未捕获的页面异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '))

  await browser.close().catch(() => {})
} catch (error) {
  step('验收脚本本身跑通（没有中途抛异常）', false, String(error?.message ?? error))
} finally {
  killTree()
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true })
      fs.rmSync(userData, { recursive: true, force: true })
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
}

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed steps:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} user-journey checks passed`)
console.log(`截图在 ${path.relative(weaveRoot, shotsDir)}`)
process.exit(failed.length ? 1 : 0)
