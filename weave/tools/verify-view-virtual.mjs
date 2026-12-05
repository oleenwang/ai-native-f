// Acceptance for task-34: windowed rendering of the four non-detail views.
//
//   node tools/verify-view-virtual.mjs                    build, serve, run
//   WEAVE_URL=http://127.0.0.1:5184/ node tools/verify-view-virtual.mjs
//
// Why a fake bridge: a 5000-entry directory is the whole point, and the browser
// prototype's mock tree is compiled in (src/mock/fs.ts must not be touched by
// this task). So the script installs a minimal `window.weave` *before* the app
// bundle runs — the same shape the Electron preload exposes — and serves the
// directories from memory. Everything above that seam is the real UI: Pane,
// LocationBar, FileList, the four views and the shared useVirtualGrid hook.
//
// What is asserted:
//   • constant exports and per-view wiring (the documented numbers)
//   • 5000 entries → each view renders < 300 tiles, not 5000
//   • the row window moves when the *container* scrolls
//   • column count follows container width (ResizeObserver) and the formula
//   • the > 200 threshold: 199 renders everything, 201 does not
//   • keyboard navigation still reaches the selected item after a scroll
//   • no console/page errors
//
// Prints N/M and exits non-zero on any failure.

import { chromium } from 'playwright-core'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer, projectRoot } from './static-server.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const NODE = process.execPath
const VITE = path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js')
const CHROME =
  process.env.WEAVE_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROOT = path.join(projectRoot, 'src', 'components', 'views')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

/** The four windowed views plus the numbers task-34 fixes for each one. */
const VIEWS = [
  { mode: 'icons', label: '图标视图', minColumnWidth: 104, rowHeight: 96 },
  { mode: 'list', label: '列表视图', minColumnWidth: 220, rowHeight: 24 },
  { mode: 'content', label: '内容视图', minColumnWidth: 320, rowHeight: 86 },
  { mode: 'wall', label: '照片墙视图', minColumnWidth: 160, rowHeight: 140 },
]

/** Directories served by the fake bridge. Generated in memory, never on disk. */
const DATASETS = {
  'C:/virtual/big': 5000,
  'C:/virtual/mid-201': 201,
  'C:/virtual/small-199': 199,
}

const WIDE = { width: 1440, height: 900 }
const NARROW = { width: 900, height: 900 }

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

/* ---------------------------------------------------------------------------
 * 1. Source-level checks: the exported constants and the per-view wiring.
 *
 * The numbers are the contract in task-34, and a behavioural check alone would
 * not catch e.g. IconView quietly using 120px columns.
 * ------------------------------------------------------------------------- */

function sourceCheck() {
  const hookPath = path.join(ROOT, 'useVirtualGrid.ts')
  const hook = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, 'utf8') : ''
  check(
    'useVirtualGrid 导出 VIRTUALIZE_ABOVE = 200',
    /export const VIRTUALIZE_ABOVE = 200\b/.test(hook),
    hookPath.endsWith('useVirtualGrid.ts') ? '' : 'hook missing',
  )
  check(
    'useVirtualGrid 用 ResizeObserver 感知容器宽度',
    /new ResizeObserver\b/.test(hook),
  )
  check(
    'useVirtualGrid 用 passive scroll 监听容器滚动',
    /addEventListener\('scroll', onScroll, \{ passive: true \}\)/.test(hook),
  )

  const fileList = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'FileList.tsx'), 'utf8')
  check(
    '阈值与详细视图一致（FileList 的 VIRTUALIZE_ABOVE 也是 200）',
    /export const VIRTUALIZE_ABOVE = 200\b/.test(fileList),
  )

  const wiring = {
    IconView: [/ICON_MIN_COLUMN_W = 104\b/, /ICON_ROW_H = 96\b/],
    ListView: [/LIST_MIN_COLUMN_W = 220\b/, /LIST_ROW_H = 24\b/],
    ContentView: [/CONTENT_MIN_COLUMN_W = 320\b/, /CONTENT_ROW_H = 86\b/],
    WallView: [/WALL_MIN_COLUMN_W = 160\b/, /WALL_ROW_H = 140\b/],
  }
  for (const [file, patterns] of Object.entries(wiring)) {
    const text = fs.readFileSync(path.join(ROOT, `${file}.tsx`), 'utf8')
    const ok = patterns.every((pattern) => pattern.test(text)) && /from '\.\/useVirtualGrid'/.test(text)
    check(`${file} 接入 useVirtualGrid（列宽 / 行高按 task-34）`, ok, patterns.map(String).join(' '))
  }
}

/* ---------------------------------------------------------------------------
 * 2. The fake bridge, installed before the app bundle.
 * ------------------------------------------------------------------------- */

function installFakeBridge({ datasets }) {
  const normalize = (value) =>
    String(value ?? '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '') || '/'

  const cache = new Map()
  const entriesFor = (key) => {
    if (cache.has(key)) return cache.get(key)
    const count = datasets[key] ?? 0
    const list = []
    for (let index = 0; index < count; index += 1) {
      const name = `file-${String(index).padStart(5, '0')}.bin`
      list.push({
        name,
        path: `${key}\\${name}`,
        type: 'file',
        size: 1024 + index,
        modified: 1733000000000 + index * 60000,
      })
    }
    cache.set(key, list)
    return list
  }

  const unavailable = (reason, error) => Promise.resolve({ ok: false, reason, error })

  window.weave = {
    runtime: { platform: 'win32', isElectron: true, versions: { electron: 'verify' } },
    fs: {
      roots: async () => ['C:/virtual'],
      list: async (target) => ({
        ok: true,
        path: String(target),
        entries: entriesFor(normalize(target)),
      }),
      stat: async () => ({ ok: false, error: 'virtual fs has no stat' }),
      read: async () => ({ ok: false, error: 'virtual fs does not read files' }),
      readBinary: async () => ({ ok: false, error: 'virtual fs does not read files' }),
      thumbnail: async () => unavailable('unavailable', 'virtual fs has no thumbnails'),
      imageInfo: async () => unavailable('unavailable', 'virtual fs has no image info'),
    },
  }
}

/* ---------------------------------------------------------------------------
 * 3. Page helpers
 * ------------------------------------------------------------------------- */

async function navigate(page, target) {
  const input = page.locator('.location__input').first()
  await input.click()
  await input.fill(target)
  await input.press('Enter')
  await page.waitForTimeout(450)
}

async function setView(page, mode) {
  await page.locator(`[data-view-mode="${mode}"]`).first().click()
  await page.waitForTimeout(400)
}

/** Read what the current view actually put in the DOM. */
function readView(page, mode) {
  return page.evaluate((viewMode) => {
    const scroller = document.querySelector(`[data-view="${viewMode}"]`)
    const sizer = document.querySelector(`[data-virtual="${viewMode}"]`)
    const tiles = scroller
      ? [...scroller.querySelectorAll('[data-file-path]')]
      : []
    const selected = scroller
      ? scroller.querySelector('[data-file-path][aria-selected="true"]')
      : null
    const rect = selected?.getBoundingClientRect()
    const hostRect = scroller?.getBoundingClientRect()
    return {
      hasScroller: Boolean(scroller),
      virtual: Boolean(sizer),
      columns: sizer ? Number(sizer.getAttribute('data-columns')) : 0,
      rowStart: sizer ? Number(sizer.getAttribute('data-row-start')) : 0,
      rowEnd: sizer ? Number(sizer.getAttribute('data-row-end')) : 0,
      tiles: tiles.length,
      // The virtualised list must keep both attributes: data-file-path is what
      // the existing suites assert on, data-path is what task-34 names.
      bothPathAttrs: tiles.filter((element) => element.dataset.path === element.dataset.filePath)
        .length,
      nodes: scroller ? scroller.querySelectorAll('*').length : 0,
      scrollerWidth: scroller ? scroller.clientWidth : 0,
      scrollTop: scroller ? Math.round(scroller.scrollTop) : 0,
      scrollHeight: scroller ? Math.round(scroller.scrollHeight) : 0,
      clientHeight: scroller ? scroller.clientHeight : 0,
      selectedPath: selected ? selected.getAttribute('data-file-path') : null,
      // Relative to the scroll container, not the window: that is what "in the
      // viewport" means for an inner scroller.
      selectedTop: rect && hostRect ? Math.round(rect.top - hostRect.top) : null,
      selectedBottom: rect && hostRect ? Math.round(rect.bottom - hostRect.top) : null,
    }
  }, mode)
}

async function scrollContainer(page, mode, top) {
  await page.evaluate(
    ({ viewMode, next }) => {
      const scroller = document.querySelector(`[data-view="${viewMode}"]`)
      if (scroller) scroller.scrollTop = next
    },
    { viewMode: mode, next: top },
  )
  await page.waitForTimeout(320)
}

/** Entries in a directory are named file-00000.bin … so the index is readable. */
function tileIndex(tilePath) {
  const match = /file-(\d+)\.bin$/.exec(tilePath ?? '')
  return match ? Number(match[1]) : -1
}

/** Measure rAF frame rate while the container keeps scrolling. */
async function measureScrollFps(page, mode) {
  return page.evaluate(async (viewMode) => {
    const scroller = document.querySelector(`[data-view="${viewMode}"]`)
    if (!scroller) return { fps: 0, frames: 0 }
    scroller.scrollTop = 0
    const start = performance.now()
    const deadline = start + 900
    let frames = 0
    await new Promise((resolve) => {
      const loop = () => {
        frames += 1
        scroller.scrollTop += 260
        if (performance.now() < deadline) requestAnimationFrame(loop)
        else resolve()
      }
      requestAnimationFrame(loop)
    })
    const elapsed = performance.now() - start
    return { fps: Math.round((frames / elapsed) * 1000), frames }
  }, mode)
}

/* ---------------------------------------------------------------------------
 * 4. Main
 * ------------------------------------------------------------------------- */

let server = null
let browser = null

async function main() {
  sourceCheck()

  let url = process.env.WEAVE_URL
  if (!url) {
    console.log('\n── 1/2  build ──────────────────────────────────')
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
  const context = await browser.newContext({ viewport: WIDE })
  await context.addInitScript(installFakeBridge, { datasets: DATASETS })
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
  await page.waitForTimeout(900)
  check('页面加载（注入 5000 条虚拟目录后）', (await page.locator('.location__input').count()) > 0)

  /* ---- A. 5000 entries: every view renders a window, not the directory ---- */

  await navigate(page, 'C:\\virtual\\big')
  await page.waitForTimeout(500)

  const big = {}
  for (const view of VIEWS) {
    await setView(page, view.mode)
    const state = await readView(page, view.mode)
    big[view.mode] = state

    check(
      `${view.label}：5000 条时进入窗口化`,
      state.hasScroller && state.virtual && state.tiles > 0,
      `virtual=${state.virtual} tiles=${state.tiles}`,
    )
    check(
      `${view.label}：DOM 条目数远小于 5000（< 300）`,
      state.tiles < 300,
      `${state.tiles} 个 [data-file-path]，总节点 ${state.nodes}`,
    )
    check(
      `${view.label}：列数 = max(1, floor(容器宽 / ${view.minColumnWidth}))`,
      state.columns === Math.max(1, Math.floor(state.scrollerWidth / view.minColumnWidth)),
      `columns=${state.columns}, width=${state.scrollerWidth}`,
    )
    check(
      `${view.label}：每条都带 data-path 与 data-file-path`,
      state.bothPathAttrs === state.tiles && state.tiles > 0,
      `${state.bothPathAttrs}/${state.tiles}`,
    )

    // Scroll a hundred rows down: the window, not the data, must move.
    const targetRow = 100
    await scrollContainer(page, view.mode, targetRow * view.rowHeight)
    const scrolled = await readView(page, view.mode)
    check(
      `${view.label}：容器滚动后渲染的行窗口变化`,
      scrolled.rowStart >= targetRow - 10 &&
        scrolled.rowStart <= targetRow &&
        scrolled.rowStart > state.rowStart &&
        scrolled.rowEnd > scrolled.rowStart &&
        scrolled.tiles < 300,
      `row ${state.rowStart}–${state.rowEnd} → ${scrolled.rowStart}–${scrolled.rowEnd}, scrollTop=${scrolled.scrollTop}`,
    )
    // Back to the top for the next checks.
    await scrollContainer(page, view.mode, 0)
  }

  /* ---- B. Columns follow the container width ---------------------------- */

  await setView(page, 'icons')
  const wideIcons = await readView(page, 'icons')
  await page.setViewportSize(NARROW)
  await page.waitForTimeout(600)
  const narrowIcons = await readView(page, 'icons')
  check(
    '图标视图：容器拉窄后列数减少',
    narrowIcons.columns < wideIcons.columns,
    `${wideIcons.columns} 列 (${wideIcons.scrollerWidth}px) → ${narrowIcons.columns} 列 (${narrowIcons.scrollerWidth}px)`,
  )
  check(
    '图标视图：拉窄后列数仍符合公式（ResizeObserver 已重算）',
    narrowIcons.columns === Math.max(1, Math.floor(narrowIcons.scrollerWidth / 104)),
    `columns=${narrowIcons.columns}, width=${narrowIcons.scrollerWidth}`,
  )
  await page.setViewportSize(WIDE)
  await page.waitForTimeout(600)
  const restoredIcons = await readView(page, 'icons')
  check(
    '图标视图：拉宽后列数恢复',
    restoredIcons.columns === wideIcons.columns,
    `${narrowIcons.columns} → ${restoredIcons.columns}`,
  )

  /* ---- C. The > 200 threshold ------------------------------------------ */

  await navigate(page, 'C:\\virtual\\small-199')
  await setView(page, 'icons')
  const small = await readView(page, 'icons')
  check(
    '199 条：全量渲染（无窗口化 sizer，199 个条目全在 DOM）',
    !small.virtual && small.tiles === 199,
    `virtual=${small.virtual} tiles=${small.tiles}`,
  )

  await navigate(page, 'C:\\virtual\\mid-201')
  await setView(page, 'icons')
  const mid = await readView(page, 'icons')
  check(
    '201 条：开始窗口化（DOM 条目 < 201）',
    mid.virtual && mid.tiles < 201 && mid.tiles > 0,
    `virtual=${mid.virtual} tiles=${mid.tiles}`,
  )
  check(
    '201 条：窗口覆盖的行数少于总行数',
    mid.rowEnd < Math.ceil(201 / Math.max(1, mid.columns)),
    `rows 0–${mid.rowEnd} / ${Math.ceil(201 / Math.max(1, mid.columns))}`,
  )

  /* ---- D. Keyboard navigation still reveals the selected tile ----------- */

  await navigate(page, 'C:\\virtual\\big')
  await setView(page, 'icons')
  await scrollContainer(page, 'icons', 120 * 96)
  const beforeClick = await readView(page, 'icons')
  // Click a tile a few rows below the window top so Playwright does not have to
  // scroll it into view itself.
  const tileToClick = page
    .locator('[data-view="icons"] [data-file-path]')
    .nth(Math.max(0, beforeClick.columns * 6))
  await tileToClick.click()
  await page.waitForTimeout(250)
  const clicked = await readView(page, 'icons')
  const clickedIndex = tileIndex(clicked.selectedPath)

  // Enough presses to walk out of the rendered window: visible rows + overscan.
  const presses = Math.min(
    400,
    (Math.ceil(clicked.clientHeight / 96) + 10) * Math.max(1, clicked.columns),
  )
  for (let press = 0; press < presses; press += 1) await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(600)
  const afterKeys = await readView(page, 'icons')
  const selectedIndex = tileIndex(afterKeys.selectedPath)

  check(
    '键盘 ↑↓：选中项逐条前进（跨出已渲染窗口也继续）',
    clickedIndex >= 0 && selectedIndex === clickedIndex + presses,
    `${clickedIndex} → ${selectedIndex}（期望 ${clickedIndex + presses}，${presses} 次按键）`,
  )
  check(
    '键盘 ↑↓：滚动后选中项仍在视口内（容器被滚到位）',
    afterKeys.selectedTop !== null &&
      afterKeys.selectedTop >= -2 &&
      afterKeys.selectedBottom <= afterKeys.clientHeight + 4,
    `selected rect ${afterKeys.selectedTop}–${afterKeys.selectedBottom} / viewport 0–${afterKeys.clientHeight}`,
  )
  check(
    '键盘 ↑↓：导航过程确实滚动了容器',
    afterKeys.scrollTop > clicked.scrollTop,
    `scrollTop ${clicked.scrollTop} → ${afterKeys.scrollTop}`,
  )

  /* ---- E. Cost of a 5000-entry directory -------------------------------- */

  for (const view of VIEWS) {
    await setView(page, view.mode)
    const state = await readView(page, view.mode)
    check(
      `${view.label}：整棵子树节点数 < 2000（含图标/缩略图占位）`,
      state.nodes > 0 && state.nodes < 2000,
      `${state.nodes} 个节点 / ${state.tiles} 个条目`,
    )
  }

  await setView(page, 'icons')
  const fps = await measureScrollFps(page, 'icons')
  check(
    '图标视图：持续滚动时帧率可接受（headless 参考值 ≥ 20fps）',
    fps.fps >= 20,
    `${fps.fps} fps（${fps.frames} 帧 / 0.8s）`,
  )

  /* ---- F. Still clean --------------------------------------------------- */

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
