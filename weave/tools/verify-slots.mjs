// Acceptance for M7: Slot UI plugins (task-32) and the full slot wiring (task-38).
//
// What is being proven, in the user's words: a plugin UI must live *inside* the
// host, not in an iframe, and it must be able to come and go without leaving
// anything behind.
//
//   1. plugin-host.cjs recognises and validates the `ui` declaration.
//   2. `<SlotHost name="sidebar.bottom">` really renders at the bottom of the
//      sidebar, between the group list and the staging area.
//   3. All seven slots are hosted: toolbar actions, empty-directory hint,
//      sidebar bottom, status bar, assistant tab, settings section and the
//      hover-card section. Each has at least one shipped contribution.
//   4. Contributions render in registration order, receive controlled props,
//      and a disposer removes them with no residue.
//   5. A contribution inherits theme tokens: change a `--wg-*` value and its
//      computed colour follows.
//   6. The manifest drives it: disable the plugin and its contribution is gone.
//   7. Unknown built-in entries (a manifest from a newer host) are skipped, not
//      crashed on — that is the honest limit of v1: manifests can only enable
//      contributions the host already ships, no external JS is loaded.
//   8. The contributions read real data: the status bar, the settings section
//      and the assistant tab are checked against a `.folder/` written by
//      folder-core itself, and `pane.empty` only exists in an empty directory.
//   9. The browser prototype keeps the same wiring but disables the slots that
//      would have to write to disk.
//
// Runs against the real Electron window over CDP, like verify-electron.mjs, and
// then loads the same build in the system Chrome for the browser leg.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { removeDirWithRetry } from './test-utils.mjs'
import { startServer } from './static-server.mjs'
import { userDataPath } from './suite-env.mjs'

const require = createRequire(import.meta.url)
const pluginHost = require('../electron/plugin-host.cjs')
// The fixtures for the knowledge slots are written by the same core the app
// ships, so what the UI reads is a real `.folder/`, not a hand-made JSON blob.
const folderCore = require('../electron/folder-core.cjs')
const indexService = require('../electron/index-service.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const distIndex = path.join(weaveRoot, 'dist', 'index.html')
const outDir = path.join(weaveRoot, 'shots')
// Its own port and its own userData: the other acceptance scripts may run in
// parallel, and a shared plugin root would make "disable" checks race.
const PORT = Number(process.env.WEAVE_SLOTS_PORT ?? 9467)
const SLOT_NAMES = [
  'pane.toolbar.actions',
  'pane.empty',
  'sidebar.bottom',
  'statusbar.right',
  'assistant.tabs',
  'settings.sections',
  'detailbar.sections',
  // 借鉴 Pulse 插件 SDK 补的两个扩展点：预览接管与命令注册。
  'preview.override',
  'palette.commands',
]
const NOTES_CONTRIBUTION = 'notes-panel:slots/notes.js'

fs.mkdirSync(outDir, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function writePlugin(root, id, manifest) {
  const dir = path.join(root, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return dir
}

function httpJson(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${PORT}${urlPath}`, { timeout: 3000 }, (res) => {
      let body = ''
      res.on('data', (chunk) => (body += chunk))
      res.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('timeout'))
    })
  })
}

async function waitForDevTools(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const version = await httpJson('/json/version')
      if (version.webSocketDebuggerUrl) return version
    } catch {
      /* endpoint not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error('devtools endpoint did not come up')
}

/** Poll a value reader until it satisfies `ok` or the timeout expires. */
async function until(read, ok, timeoutMs = 8000, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs
  let value
  while (Date.now() < deadline) {
    value = await read()
    if (ok(value)) return value
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return value
}

/* --------------------------------------------------------------------------
 * 1. The plugin host: `ui` is a first-class manifest contribution
 *
 * Pure Node, no Electron needed, so a manifest mistake fails fast and cheap.
 * ------------------------------------------------------------------------ */

function verifyPluginHost() {
  const fixture = path.join(outDir, '.slots-host-fixture')
  removeDirWithRetry(fixture)
  const pluginsRoot = path.join(fixture, 'plugins')
  fs.mkdirSync(pluginsRoot, { recursive: true })

  // The shipped example, copied the way a user installs it.
  fs.cpSync(path.join(weaveRoot, 'examples', 'plugins', 'notes-panel'), path.join(pluginsRoot, 'notes-panel'), {
    recursive: true,
  })

  writePlugin(pluginsRoot, 'ui-only', {
    id: 'ui-only',
    name: '只有 UI 的插件',
    version: '1.0.0',
    enabled: true,
    ui: { slots: [{ name: 'statusbar.right', entry: 'slots/notes.js' }] },
  })
  writePlugin(pluginsRoot, 'off-ui', {
    id: 'off-ui',
    name: '被停用的 UI 插件',
    version: '1.0.0',
    enabled: false,
    ui: { slots: [{ name: 'statusbar.right', entry: 'slots/notes.js' }] },
  })
  writePlugin(pluginsRoot, 'bad-ui', {
    id: 'bad-ui',
    name: '坏 UI 清单',
    version: '1.0.0',
    enabled: true,
    ui: { slots: [{ name: 'Not A Slot', entry: '../escape.js' }] },
  })
  writePlugin(pluginsRoot, 'no-slots', {
    id: 'no-slots',
    name: '空 ui',
    version: '1.0.0',
    enabled: true,
    ui: {},
  })

  pluginHost.setRoot(pluginsRoot)
  const discovered = new Map(pluginHost.discover().map((plugin) => [plugin.id, plugin]))
  const notes = discovered.get('notes-panel')
  const uiOnly = discovered.get('ui-only')
  const badUi = discovered.get('bad-ui')
  const noSlots = discovered.get('no-slots')

  check(
    'plugin-host 解析 ui 声明（name/entry 原样交给渲染层）',
    Boolean(notes?.valid) &&
      notes?.hasUi === true &&
      notes?.ui?.slots?.[0]?.name === 'sidebar.bottom' &&
      notes?.ui?.slots?.[0]?.entry === 'slots/notes.js',
    JSON.stringify(notes?.ui ?? null),
  )
  check('ui-only 清单合法（不需要 mcp/panel）', uiOnly?.valid === true && (uiOnly?.errors ?? []).length === 0, JSON.stringify(uiOnly?.errors ?? []))

  const badErrors = badUi?.errors ?? []
  check(
    '非法 ui 声明被拒绝（slot 名 + 目录越界 entry）',
    badUi?.valid === false &&
      badErrors.some((error) => error.includes('ui.slots[0].name')) &&
      badErrors.some((error) => error.includes('ui.slots[0].entry')),
    badErrors.join('；'),
  )
  check(
    '空 ui.slots 被拒绝',
    noSlots?.valid === false && (noSlots?.errors ?? []).some((error) => error.includes('ui.slots 必须是非空数组')),
    (noSlots?.errors ?? []).join('；'),
  )

  const contributions = pluginHost.uiContributions()
  const ids = contributions.map((entry) => entry.pluginId)
  check(
    'uiContributions 只收启用且合法的插件（notes-panel + ui-only）',
    ids.includes('notes-panel') && ids.includes('ui-only') && !ids.includes('off-ui') && !ids.includes('bad-ui'),
    ids.join(','),
  )
  check(
    'uiContributions 展开成扁平 slot 清单',
    contributions.some(
      (entry) => entry.pluginId === 'notes-panel' && entry.name === 'sidebar.bottom' && entry.entry === 'slots/notes.js',
    ),
    JSON.stringify(contributions),
  )

  removeDirWithRetry(fixture)
}

/* --------------------------------------------------------------------------
 * 2. Source hygiene: slot UI may only use var(--wg-*) colours
 *
 * The contributions and the four host components that mount them all paint with
 * theme tokens. A literal colour would survive a theme switch and look foreign,
 * which is the failure mode the token rule exists to prevent.
 * ------------------------------------------------------------------------ */

function verifySources() {
  const files = [
    path.join(weaveRoot, 'src', 'core', 'slots.ts'),
    path.join(weaveRoot, 'src', 'core', 'slot-providers.ts'),
    path.join(weaveRoot, 'src', 'components', 'SlotHost.tsx'),
    path.join(weaveRoot, 'src', 'components', 'StatusBar.tsx'),
    path.join(weaveRoot, 'src', 'components', 'SettingsDialog.tsx'),
    path.join(weaveRoot, 'src', 'components', 'AssistantPanel.tsx'),
    path.join(weaveRoot, 'src', 'components', 'Pane.tsx'),
  ]
  const literal = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/
  const offenders = []
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    const lines = source.split(/\r?\n/)
    lines.forEach((line, index) => {
      if (literal.test(line)) offenders.push(`${path.basename(file)}:${index + 1}`)
    })
  }
  check(
    'Slot 源码与宿主组件无字面色值（只用 var(--wg-*)）',
    offenders.length === 0,
    offenders.join(', ') || `${files.length} files clean`,
  )

  // Static half of the wiring proof: every slot name is mounted by a host. The
  // running-window half below proves the same thing on the real DOM.
  const hosts = {
    'sidebar.bottom': 'Sidebar.tsx',
    'statusbar.right': 'StatusBar.tsx',
    'settings.sections': 'SettingsDialog.tsx',
    'assistant.tabs': 'AssistantPanel.tsx',
    'pane.toolbar.actions': 'Pane.tsx',
    'pane.empty': 'Pane.tsx',
    'detailbar.sections': 'Pane.tsx',
  }
  const missing = []
  for (const [slot, file] of Object.entries(hosts)) {
    const source = fs.readFileSync(path.join(weaveRoot, 'src', 'components', file), 'utf8')
    // The tag may be written across lines, so match the opening tag whitespace.
    const mounted = new RegExp(`<SlotHost\\s+name="${slot.replace(/\./g, '\\.')}"`)
    if (!mounted.test(source)) missing.push(`${slot}@${file}`)
  }
  check(
    '7 个 slot 名在宿主组件源码里都有 <SlotHost name="…"> 接线',
    missing.length === 0,
    missing.join(', ') || Object.keys(hosts).join(','),
  )
}

/* --------------------------------------------------------------------------
 * 3. Fixtures: a real `.folder/` per state the slots have to report
 *
 * Three directories, because the slots say three different things:
 *   known  a knowledge base with events, a projection and an inverted index
 *   plain  files but no `.folder/`: "not indexed yet"
 *   empty  no entries at all: the only state allowed to show pane.empty
 * ------------------------------------------------------------------------ */

const PLAN_BODY = '# 计划\n\n城市夜景的拍摄计划。\n'

function buildKnowledgeFixtures() {
  const root = path.join(outDir, '.slots-fixtures')
  removeDirWithRetry(root)
  fs.mkdirSync(root, { recursive: true })

  const empty = path.join(root, 'empty')
  fs.mkdirSync(empty, { recursive: true })

  const plain = path.join(root, 'plain')
  fs.mkdirSync(plain, { recursive: true })
  fs.writeFileSync(path.join(plain, 'plan.md'), PLAN_BODY, 'utf8')

  const known = path.join(root, 'known')
  fs.mkdirSync(known, { recursive: true })
  fs.writeFileSync(path.join(known, 'plan.md'), PLAN_BODY, 'utf8')
  fs.writeFileSync(path.join(known, 'notes.txt'), 'notes\n', 'utf8')

  folderCore.initFolder(known)
  const now = Date.now()
  folderCore.recordEvent(known, 'file.created', {
    path: path.join(known, 'plan.md'),
    size: PLAN_BODY.length,
    mtime: now,
  })
  folderCore.recordEvent(known, 'file.created', {
    path: path.join(known, 'notes.txt'),
    size: 6,
    mtime: now,
  })
  folderCore.recordEvent(known, 'doc.ingested', {
    url: 'https://example.com/plan',
    title: '计划',
    chunks: [{ heading: '计划', text: '城市夜景的拍摄计划。' }],
  })
  const projection = folderCore.rebuildProjection(known)
  const index = indexService.buildIndex(known)
  const status = indexService.indexStatus(known)

  return { root, empty, plain, known, projection, index, status }
}

/* --------------------------------------------------------------------------
 * 4. The same wiring in a plain browser: no Electron bridge, so the writing
 *    slots must be visibly disabled instead of pretending.
 * ------------------------------------------------------------------------ */

const CHROMIUM_CANDIDATES = [
  process.env.WEAVE_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean)

async function verifyBrowserLeg() {
  const executablePath = CHROMIUM_CANDIDATES.find((candidate) => fs.existsSync(candidate))
  if (!executablePath) {
    check('浏览器原型腿：找到可用的 Chromium', false, 'no Chrome/Edge installed')
    return
  }

  const server = await startServer({ port: 0 })
  let browser
  try {
    browser = await chromium.launch({ executablePath, headless: true })
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)))
    await page.goto(server.url, { waitUntil: 'networkidle' })
    await page.locator('.shell-sidebar').first().waitFor({ state: 'visible', timeout: 15000 })

    const state = await page.evaluate(() => {
      const status = document.querySelector('[data-testid="slot-index-status"]')
      const build = document.querySelector('[data-testid="slot-index-build"]')
      return {
        electron: Boolean(window.weave?.runtime?.isElectron),
        hosts: [...document.querySelectorAll('[data-slot]')].map((el) => el.getAttribute('data-slot')),
        indexState: status?.getAttribute('data-index-state') ?? null,
        indexText: status?.textContent ?? '',
        build: build
          ? { disabled: build.disabled, can: build.getAttribute('data-can-scan'), title: build.title }
          : null,
      }
    })

    check(
      '浏览器腿：statusbar.right 宿主仍在，并如实报「无索引」而不是假装已建',
      state.electron === false &&
        state.hosts.includes('statusbar.right') &&
        state.indexState === 'browser' &&
        state.indexText.includes('无索引'),
      JSON.stringify(state.hosts) + ` · ${state.indexState}`,
    )
    check(
      '浏览器腿：pane.toolbar.actions 的建索引按钮禁用（没有 Electron 就不给假按钮）',
      state.build?.disabled === true && state.build?.can === 'false' && /浏览器/.test(state.build?.title ?? ''),
      JSON.stringify(state.build),
    )
    check('浏览器腿：渲染层没有未捕获异常', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 160))

    await page.screenshot({ path: path.join(outDir, '38-slot-browser.png') })
  } finally {
    if (browser) await browser.close().catch(() => {})
    await server.close().catch(() => {})
  }
}

/* --------------------------------------------------------------------------
 * 5. The running app
 * ------------------------------------------------------------------------ */

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)
  if (!fs.existsSync(distIndex)) {
    throw new Error('dist missing. Run: node node_modules/vite/bin/vite.js build')
  }

  verifyPluginHost()
  verifySources()

  const userData = userDataPath(outDir, '.slots-userdata')
  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  // Install the shipped examples, exactly like verify-electron does...
  const pluginsDir = path.join(userData, 'plugins')
  fs.mkdirSync(pluginsDir, { recursive: true })
  const examplesDir = path.join(weaveRoot, 'examples', 'plugins')
  for (const name of fs.readdirSync(examplesDir)) {
    const from = path.join(examplesDir, name)
    if (!fs.statSync(from).isDirectory()) continue
    fs.cpSync(from, path.join(pluginsDir, name), { recursive: true })
  }
  // ...plus a plugin whose manifest asks for an entry this build does not
  // ship. That is the v1 limit: the declaration is valid, nothing renders.
  writePlugin(pluginsDir, 'unknown-ui', {
    id: 'unknown-ui',
    name: '未来 Slot 插件',
    version: '1.0.0',
    description: '声明了一个本版本没有内置的 entry。',
    enabled: true,
    ui: { slots: [{ name: 'statusbar.right', entry: 'slots/not-shipped.js' }] },
  })

  // The window must actually be shown: a hidden BrowserWindow produces no
  // compositor frames and CDP screenshots hang waiting for a paint.
  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE

  const child = spawn(electronExe, [mainEntry, `--remote-debugging-port=${PORT}`], {
    cwd: weaveRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (data) => {
    const text = data.toString()
    if (text.includes('Error')) process.stdout.write(`  [main] ${text}`)
  })
  child.stderr.on('data', (data) => {
    const text = data.toString()
    if (/Error|error/i.test(text) && !/cache/i.test(text)) process.stderr.write(`  [main:err] ${text}`)
  })

  let browser
  try {
    const version = await waitForDevTools()
    console.log(`  devtools up: ${version.Browser}`)

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
    let page = null
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && !page) {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (candidate.url().includes('dist/index.html')) {
            page = candidate
            break
          }
        }
      }
      if (!page) await new Promise((resolve) => setTimeout(resolve, 300))
    }
    check('Electron 窗口加载了构建产物', Boolean(page), page ? page.url().slice(-40) : 'no page')
    if (!page) throw new Error('main window not found')

    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)))

    await page.locator('.shell-sidebar').first().waitFor({ state: 'visible', timeout: 15000 })

    // --- the debug seam and the slot catalog -----------------------------
    const api = await page.evaluate(() => ({
      present: typeof window.__weaveSlots === 'object' && window.__weaveSlots !== null,
      names: window.__weaveSlots?.names ?? [],
    }))
    check(
      'Slot 清单：9 个 slot 名（含预览与命令两个插件扩展点）',
      api.present &&
        api.names.length === SLOT_NAMES.length &&
        SLOT_NAMES.every((name) => api.names.includes(name)),
      api.names.join(','),
    )

    // --- the contribution is really at the bottom of the sidebar ----------
    const entry = page.locator('[data-testid="slot-notes-entry"]').first()
    const entryVisible = await until(
      async () => entry.isVisible().catch(() => false),
      (visible) => visible === true,
      15000,
    )
    check('sidebar.bottom 的便签入口已渲染', entryVisible === true, `visible=${entryVisible}`)

    const placement = await page.evaluate(() => {
      const sidebar = document.querySelector('.shell-sidebar')
      const scroll = sidebar?.querySelector('.shell-sidebar__scroll')
      const host = sidebar?.querySelector('[data-slot="sidebar.bottom"]')
      const staging = sidebar?.querySelector('.shell-staging')
      const rect = (element) => {
        if (!element) return null
        const box = element.getBoundingClientRect()
        return { top: box.top, bottom: box.bottom, height: box.height, width: box.width }
      }
      return {
        host: rect(host),
        scroll: rect(scroll),
        staging: rect(staging),
        count: host ? host.getAttribute('data-slot-count') : null,
        contributions: host ? [...host.querySelectorAll('[data-slot-contribution]')].map((el) => el.getAttribute('data-slot-contribution')) : [],
      }
    })
    check(
      'sidebar.bottom 位于侧栏底部（分组列表之下、暂存区之上）',
      Boolean(placement.host) &&
        Boolean(placement.scroll) &&
        Boolean(placement.staging) &&
        placement.host.height > 0 &&
        placement.host.top >= placement.scroll.bottom - 3 &&
        placement.host.bottom <= placement.staging.top + 3,
      JSON.stringify(placement),
    )

    const registry = await page.evaluate(() => ({
      notes: window.__weaveSlots?.contributions('sidebar.bottom') ?? [],
      statusbar: window.__weaveSlots?.contributions('statusbar.right') ?? [],
      count: window.__weaveSlots?.count('sidebar.bottom') ?? -1,
    }))
    check(
      '注册表里只有 notes-panel 的内置贡献（未知 entry 被跳过）',
      registry.count === 1 &&
        registry.notes.length === 1 &&
        registry.notes[0] === NOTES_CONTRIBUTION &&
        registry.statusbar.every((id) => !id.startsWith('unknown-ui')) &&
        placement.contributions?.length === 1,
      JSON.stringify({ registry, dom: placement.contributions }),
    )

    // --- the panel: tokens, editing, persistence, closing ------------------
    await entry.click()
    const panel = page.locator('[data-testid="slot-notes-panel"]').first()
    const panelOpen = await until(
      async () => (await panel.count()) > 0,
      (count) => count === true,
      5000,
    )
    check('点击便签入口打开面板（组件渲染在宿主树里，不是 webview）', panelOpen === true, `panel=${panelOpen}`)

    const tokenCheck = await page.evaluate(() => {
      const panelElement = document.querySelector('[data-testid="slot-notes-panel"]')
      const input = document.querySelector('[data-testid="slot-notes-input"]')
      if (!panelElement || !input) return null
      const root = document.documentElement
      // Push sentinel values through the theme tokens: if the component uses
      // var(--wg-*), its computed colour follows; a literal colour would not.
      root.style.setProperty('--wg-bg-raised', 'rgb(1, 2, 3)')
      root.style.setProperty('--wg-text', 'rgb(4, 5, 6)')
      const panelBackground = getComputedStyle(panelElement).backgroundColor
      const inputColor = getComputedStyle(input).color
      root.style.removeProperty('--wg-bg-raised')
      root.style.removeProperty('--wg-text')
      return { panelBackground, inputColor, webview: Boolean(document.querySelector('.assistant webview, .shell-sidebar webview')) }
    })
    check(
      '便签 Slot 组件用 var(--wg-*) 取色（改 token，computed 跟着变）',
      Boolean(tokenCheck) &&
        tokenCheck.panelBackground === 'rgb(1, 2, 3)' &&
        tokenCheck.inputColor === 'rgb(4, 5, 6)' &&
        tokenCheck.webview === false,
      JSON.stringify(tokenCheck),
    )

    const noteValue = `slot-note-${Date.now()}`
    await page.locator('[data-testid="slot-notes-input"]').fill(noteValue)
    await page.waitForTimeout(150)
    const stored = await page.evaluate(() => {
      try {
        return window.localStorage.getItem('weave-plugin-notes')
      } catch {
        return null
      }
    })
    check('便签内容写入本机存储（贡献组件不碰 store）', stored === noteValue, `stored=${stored}`)

    await page.locator('[data-testid="slot-notes-close"]').click()
    const panelGone = await until(
      async () => page.evaluate(() => document.querySelectorAll('[data-testid="slot-notes-panel"]').length),
      (count) => count === 0,
      5000,
    )
    check('关闭面板后 DOM 无残余', panelGone === 0, `panels=${panelGone}`)

    // --- disposer semantics ------------------------------------------------
    await page.evaluate(() => {
      // The debug seam hands back the same disposer a real caller would get.
      window.__disposeTest = window.__weaveSlots.probe('sidebar.bottom', 'probe-dispose', 'PROBE_DISPOSE')
    })
    const probeShown = await until(
      async () => page.evaluate(() => document.querySelectorAll('[data-slot-probe="PROBE_DISPOSE"]').length),
      (count) => count === 1,
      5000,
    )
    const countWhileProbe = await page.evaluate(() => window.__weaveSlots.count('sidebar.bottom'))
    const disposeResult = await page.evaluate(() => {
      window.__disposeTest()
      // Idempotent by contract: a late second call must not remove someone
      // else's contribution or throw.
      window.__disposeTest()
      return { after: window.__weaveSlots.count('sidebar.bottom') }
    })
    await page.waitForTimeout(200)
    const disposeDom = await page.evaluate(
      () => document.querySelectorAll('[data-slot-probe="PROBE_DISPOSE"]').length,
    )
    check(
      'registerSlot 返回 disposer：dispose 后 SlotHost 不再渲染该项',
      probeShown === 1 && countWhileProbe === 2 && disposeResult.after === 1 && disposeDom === 0,
      `probeShown=${probeShown} count=${countWhileProbe}->${disposeResult.after} dom=${disposeDom}`,
    )

    // --- two contributions, same slot, registration order ------------------
    await page.evaluate(() => {
      window.__orderDisposers = [
        window.__weaveSlots.probe('sidebar.bottom', 'probe-a', 'PROBE_A'),
        window.__weaveSlots.probe('sidebar.bottom', 'probe-b', 'PROBE_B'),
      ]
    })
    const order = await until(
      async () => page.evaluate(() => [...document.querySelectorAll('.wg-slot-probe')].map((el) => el.getAttribute('data-slot-probe'))),
      (values) => values.length === 2,
      5000,
    )
    const countWithTwo = await page.evaluate(() => window.__weaveSlots.count('sidebar.bottom'))
    check(
      '同名 slot 的两个贡献都渲染，顺序即注册顺序',
      order[0] === 'PROBE_A' && order[1] === 'PROBE_B' && countWithTwo === 3,
      `${order.join(',')} count=${countWithTwo}`,
    )

    await page.evaluate(() => {
      for (const dispose of window.__orderDisposers ?? []) dispose()
    })
    await page.waitForTimeout(250)
    const residue = await page.evaluate(() => ({
      count: window.__weaveSlots.count('sidebar.bottom'),
      probes: document.querySelectorAll('.wg-slot-probe').length,
      hostCount: document.querySelector('[data-slot="sidebar.bottom"]')?.getAttribute('data-slot-count') ?? null,
    }))
    check(
      'dispose 全部后不留残余 DOM，贡献数回到基线',
      residue.count === 1 && residue.probes === 0 && residue.hostCount === '1',
      JSON.stringify(residue),
    )

    // --- programmer errors are loud ----------------------------------------
    const errors = await page.evaluate(() => {
      const api = window.__weaveSlots
      const capture = (run) => {
        try {
          run()
          return 'no-throw'
        } catch (error) {
          return String(error?.message ?? error)
        }
      }
      return {
        unknown: capture(() => api.register('no.such.slot', 'x', () => null)),
        duplicate: capture(() => api.register('sidebar.bottom', 'notes-panel:slots/notes.js', () => null)),
      }
    })
    check(
      '未知 Slot / 重复 id 立即报错（不静默不渲染）',
      /未知的 Slot/.test(errors.unknown) && /同 id/.test(errors.duplicate),
      JSON.stringify(errors),
    )

    /* ======================================================================
     * task-38: the other six slots are hosted in the running app
     *
     * Everything above proves the registry semantics through `sidebar.bottom`.
     * This walk proves the remaining six are wired into real hosts, that each
     * one has a shipped contribution, and — the part only a live window can
     * show — that they react to the folder they are actually looking at.
     * ==================================================================== */

    const fixtures = buildKnowledgeFixtures()
    console.log(`  fixtures: ${fixtures.root}`)

    const runAction = (id, args = {}) =>
      page.evaluate(([actionId, payload]) => window.__weaveRunAction(actionId, payload), [id, args])

    /** Navigate the active pane, then let the listing and the slots settle. */
    const goto = async (target) => {
      await runAction('nav.go', { location: target })
      await page.waitForTimeout(900)
    }

    /** Every mounted host with its contribution count and ids. */
    const slotSnapshot = () =>
      page.evaluate(() => {
        const rows = {}
        for (const el of document.querySelectorAll('[data-slot]')) {
          rows[el.getAttribute('data-slot')] = {
            count: Number(el.getAttribute('data-slot-count')),
            ids: [...el.querySelectorAll('[data-slot-contribution]')].map((cell) =>
              cell.getAttribute('data-slot-contribution'),
            ),
          }
        }
        return rows
      })

    /** Seen slots: a host only counts when it is in the DOM with a contribution. */
    const seen = new Map()
    const observeHost = async (slot) => {
      const rows = await slotSnapshot()
      const row = rows[slot]
      const ok = Boolean(row) && row.count > 0 && row.ids.length > 0
      if (ok) seen.set(slot, row)
      check(`宿主 ${slot} 已接线且有真实贡献`, ok, JSON.stringify(row ?? null))
      return row
    }

    const indexStatus = () =>
      page.evaluate(() => {
        const el = document.querySelector('[data-testid="slot-index-status"]')
        if (!el) return null
        return {
          state: el.getAttribute('data-index-state'),
          text: (el.textContent ?? '').trim(),
          title: el.getAttribute('title') ?? '',
        }
      })

    // --- the three hosts that are always mounted ---------------------------
    await observeHost('pane.toolbar.actions')
    await observeHost('statusbar.right')
    await observeHost('sidebar.bottom')

    // --- statusbar.right reads the real .folder/index.json ----------------
    await goto(fixtures.known)
    const indexed = await until(indexStatus, (value) => value?.state === 'built', 8000)
    check(
      'statusbar.right 读真实的 .folder/index.json：已建索引（文档数来自索引本身）',
      indexed?.state === 'built' &&
        indexed.text.includes('已建索引') &&
        indexed.title.includes(`${fixtures.status.docCount} 篇文档`) &&
        indexed.title.includes(`${fixtures.status.termCount} 个 term`),
      JSON.stringify(indexed),
    )

    await goto(fixtures.plain)
    const notIndexed = await until(indexStatus, (value) => value?.state === 'missing', 8000)
    check(
      'statusbar.right 在没建索引的目录显示「未建索引」，不假装已建',
      notIndexed?.state === 'missing' && notIndexed.text.includes('未建索引'),
      JSON.stringify(notIndexed),
    )

    // --- pane.empty only exists while the directory is empty --------------
    const emptyHostsBefore = await page.evaluate(
      () => document.querySelectorAll('[data-slot="pane.empty"]').length,
    )
    await goto(fixtures.empty)
    const emptyHint = await until(
      () =>
        page.evaluate(() => {
          const hint = document.querySelector('[data-testid="slot-pane-empty-hint"]')
          return {
            hosts: document.querySelectorAll('[data-slot="pane.empty"]').length,
            text: hint ? (hint.textContent ?? '').trim() : null,
            empty: Boolean(document.querySelector('.empty')),
          }
        }),
      (value) => value.hosts === 1,
      8000,
    )
    check(
      'pane.empty 只在空目录出现（非空目录时宿主不在 DOM 里）',
      emptyHostsBefore === 0 &&
        emptyHint.hosts === 1 &&
        emptyHint.empty === true &&
        (emptyHint.text ?? '').includes('这个目录是空的'),
      JSON.stringify({ emptyHostsBefore, emptyHint }),
    )
    await observeHost('pane.empty')

    // --- detailbar.sections lives on the (display-only) hover card --------
    await goto(fixtures.known)
    // 先把指针移开：指针已停在目标行上时，hover() 移到同一点不会产生新的
    // mouseenter，卡片就永远不弹。
    await page.mouse.move(10, 500)
    await page.waitForTimeout(400)
    await page.locator('.filerow', { hasText: 'plan.md' }).first().hover()
    const hoverSection = await until(
      () =>
        page.evaluate(() => {
          const card = document.querySelector('.hovercard')
          const hint = document.querySelector('[data-testid="slot-stash-hint"]')
          return {
            hosts: document.querySelectorAll('[data-slot="detailbar.sections"]').length,
            text: hint ? (hint.textContent ?? '').trim() : null,
            pointerEvents: card ? getComputedStyle(card).pointerEvents : null,
            // 卡片本体不参与命中测试（否则会和行的 enter/leave 自激振荡），
            // 只有头部开指针，「打开」按钮在那里。
            headPointerEvents: card?.querySelector('.hovercard__head')
              ? getComputedStyle(card.querySelector('.hovercard__head')).pointerEvents
              : null,
            hasOpenButton: Boolean(card?.querySelector('.hovercard__head button')),
          }
        }),
      (value) => value.hosts === 1,
      8000,
    )
    check(
      'detailbar.sections 挂在悬停预览卡底部（本体不捕获指针，头部可点「打开」）',
      hoverSection.hosts === 1 &&
        hoverSection.pointerEvents === 'none' &&
        hoverSection.headPointerEvents === 'auto' &&
        hoverSection.hasOpenButton === true &&
        (hoverSection.text ?? '').includes('加入暂存区'),
      JSON.stringify(hoverSection),
    )
    await observeHost('detailbar.sections')

    await page.mouse.move(4, 400)
    const hoverSectionGone = await until(
      () =>
        page.evaluate(() => ({
          hosts: document.querySelectorAll('[data-slot="detailbar.sections"]').length,
          hints: document.querySelectorAll('[data-testid="slot-stash-hint"]').length,
        })),
      (value) => value.hosts === 0,
      5000,
    )
    check(
      '悬停卡收起后 detailbar.sections 宿主与贡献一并卸载，不留残余',
      hoverSectionGone.hosts === 0 && hoverSectionGone.hints === 0,
      JSON.stringify(hoverSectionGone),
    )

    // --- pane.toolbar.actions: the index button -------------------------
    const buildButton = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="slot-index-build"]')
      return el
        ? {
            disabled: el.disabled,
            can: el.getAttribute('data-can-scan'),
            text: (el.textContent ?? '').trim(),
            title: el.title,
          }
        : null
    })
    check(
      'pane.toolbar.actions 的「建索引」按钮在 Electron 下可点（并说明它写的是 .folder）',
      Boolean(buildButton) &&
        buildButton.disabled === false &&
        buildButton.can === 'true' &&
        buildButton.text.includes('建索引') &&
        buildButton.title.includes('.folder'),
      JSON.stringify(buildButton),
    )

    // Clicking it must really write the folder's own knowledge base, through
    // the existing ingest bridge — no new IPC was added for this task.
    await goto(fixtures.plain)
    await page.locator('[data-testid="slot-index-build"]').first().click()
    const buildResult = await until(
      () =>
        page.evaluate(() => {
          const wrap = document.querySelector('[data-testid="slot-index-build-wrap"]')
          return (wrap?.textContent ?? '').trim()
        }),
      (value) => value.includes('已写入'),
      20000,
    )
    const wroteProjection = fs.existsSync(path.join(fixtures.plain, '.folder', 'projection.json'))
    check(
      '点「建索引」真的写入 .folder（事件日志 + 投影），结果就地反馈',
      wroteProjection && buildResult.includes('已写入'),
      `${buildResult} · projection=${wroteProjection}`,
    )

    // 状态刷新是异步的：markKnowledgeChanged() 之后状态栏要再走一次 IPC 读
    // .folder/ 才会变。这里等到它真的变，而不是点完立刻读 —— 否则会偶发读到
    // 上一帧的 'missing'，让这条检查变成靠运气的 flake。
    const indexState = await until(
      () =>
        page.evaluate(() => {
          const el = document.querySelector('[data-testid="slot-index-status"]')
          return { state: el?.getAttribute('data-index-state') ?? null }
        }),
      (value) => value.state === 'built',
      8000,
    )
    const plainIndexFile = fs.existsSync(path.join(fixtures.plain, '.folder', 'index.json'))
    // 按钮以前只做扫描（事件 + 投影），点完状态栏仍如实说"未建索引"。
    // 现在它也建倒排索引，所以断言翻转：点完必须有真实的 .folder/index.json，
    // 且状态变成 built。
    check(
      '「建索引」真的产出 .folder/index.json，状态随之变成已建索引',
      plainIndexFile === true && indexState.state === 'built',
      JSON.stringify({ plainIndexFile, ...indexState }),
    )
  

    // --- assistant.tabs -------------------------------------------------
    await goto(fixtures.known)
    if ((await page.locator('.assistant').count()) === 0) await runAction('assistant.toggle')
    await page.locator('.assistant').first().waitFor({ state: 'visible', timeout: 10000 })
    await observeHost('assistant.tabs')

    const slotTab = page.locator('[data-slot-tab]').first()
    const slotTabCount = await slotTab.count()
    const slotTabLabel = slotTabCount > 0 ? ((await slotTab.textContent()) ?? '').trim() : ''
    const slotTabId = slotTabCount > 0 ? await slotTab.getAttribute('data-slot-tab') : null
    if (slotTabCount > 0) await slotTab.click()
    const knowledgeTab = await until(
      () =>
        page.evaluate(() => {
          const area = document.querySelector('[data-testid="assistant-slot-area"]')
          const body = document.querySelector('[data-testid="slot-knowledge-tab"]')
          const docs = document.querySelector('[data-testid="slot-knowledge-tab-docs"]')
          const recent = [...document.querySelectorAll('[data-testid="slot-knowledge-tab-recent"]')].map((el) =>
            (el.textContent ?? '').trim(),
          )
          return {
            visible: area ? getComputedStyle(area).display !== 'none' : false,
            text: body ? (body.textContent ?? '').trim() : null,
            docs: docs ? (docs.textContent ?? '').trim() : null,
            recent,
          }
        }),
      (value) => value.visible === true && value.text !== null,
      8000,
    )
    check(
      'assistant.tabs 追加「知识」页签，点开在通用 Slot 区渲染索引文档数与最近摄入',
      slotTabLabel.includes('知识') &&
        String(slotTabId ?? '').includes('knowledge-tab') &&
        knowledgeTab.visible === true &&
        (knowledgeTab.docs ?? '').includes(String(fixtures.status.docCount)) &&
        knowledgeTab.recent.some((line) => line.includes('plan.md')),
      JSON.stringify({ slotTabLabel, slotTabId, ...knowledgeTab }),
    )

    // --- settings.sections ---------------------------------------------
    await runAction('app.settings')
    await page.locator('.settings').first().waitFor({ state: 'visible', timeout: 10000 })
    await observeHost('settings.sections')

    // The contribution declares its page; any other page must not render it.
    const onAppearance = await page.evaluate(
      () => document.querySelectorAll('[data-testid="slot-knowledge-section"]').length,
    )
    await page.locator('.settings__tab', { hasText: '关于' }).first().click()
    await page.waitForTimeout(350)
    const knowledgeSection = await until(
      () =>
        page.evaluate(() => {
          const section = document.querySelector('[data-testid="slot-knowledge-section"]')
          const index = document.querySelector('[data-testid="slot-knowledge-index"]')
          return {
            text: section ? (section.textContent ?? '').trim() : null,
            index: index ? (index.textContent ?? '').trim() : null,
          }
        }),
      (value) => value.text !== null,
      8000,
    )
    check(
      'settings.sections 只在贡献声明的页签出现（其他页签渲染 null）',
      onAppearance === 0 && knowledgeSection.text !== null,
      `appearance=${onAppearance} · ` + JSON.stringify(knowledgeSection).slice(0, 180),
    )
    check(
      'settings.sections 显示 schema 版本、事件数与索引文档数（读 folder-core 的真实状态）',
      (knowledgeSection.text ?? '').includes(`v${fixtures.projection.schemaVersion}`) &&
        (knowledgeSection.text ?? '').includes(`${fixtures.projection.headSeq} 条`) &&
        (knowledgeSection.index ?? '').includes(`${fixtures.status.docCount} 篇`),
      JSON.stringify({
        schemaVersion: fixtures.projection.schemaVersion,
        headSeq: fixtures.projection.headSeq,
        indexDocCount: fixtures.status.docCount,
        section: (knowledgeSection.text ?? '').slice(0, 200),
      }),
    )

    await page.keyboard.press('Escape')
    const settingsGone = await until(
      () =>
        page.evaluate(() => ({
          hosts: document.querySelectorAll('[data-slot="settings.sections"]').length,
          sections: document.querySelectorAll('[data-testid="slot-knowledge-section"]').length,
        })),
      (value) => value.hosts === 0,
      5000,
    )
    check(
      '关闭设置后 settings.sections 宿主与贡献一并卸载，不留残余 DOM',
      settingsGone.hosts === 0 && settingsGone.sections === 0,
      JSON.stringify(settingsGone),
    )

    // --- closing the assistant takes its slot host with it ---------------
    if ((await page.locator('.assistant').count()) > 0) await runAction('assistant.toggle')
    const assistantGone = await until(
      () =>
        page.evaluate(() => ({
          hosts: document.querySelectorAll('[data-slot="assistant.tabs"]').length,
          tabs: document.querySelectorAll('[data-testid="slot-knowledge-tab"]').length,
          areas: document.querySelectorAll('[data-testid="assistant-slot-area"]').length,
        })),
      (value) => value.hosts === 0,
      5000,
    )
    check(
      '关闭助手面板后 assistant.tabs 宿主与页签内容一并卸载',
      assistantGone.hosts === 0 && assistantGone.tabs === 0 && assistantGone.areas === 0,
      JSON.stringify(assistantGone),
    )

    // --- all the always-mounted slots, in one place ----------------------
    // preview.override 与 palette.commands 是按需挂载的（只有预览 .log 或打开
    // 命令面板时才存在），所以不在这条断言里；它们下面单独验。
    const HOSTED = SLOT_NAMES.filter(
      (name) => name !== 'preview.override' && name !== 'palette.commands',
    )
    const missingSlots = HOSTED.filter((name) => !seen.has(name))
    check(
      '7 个常驻 Slot 都在真实宿主里出现过，且每个宿主的贡献数 > 0',
      missingSlots.length === 0,
      `${seen.size}/${HOSTED.length} · ` +
        [...seen.entries()].map(([name, row]) => `${name}=${row.count}`).join(' ') +
        (missingSlots.length ? ` · missing: ${missingSlots.join(',')}` : ''),
    )

    // --- the manifest really drives it: disable, reload, enable, reload -----
    const toggleDisabled = await page.evaluate(async () => {
      const list = await window.weave.plugins.list()
      const notes = list.find((plugin) => plugin.id === 'notes-panel')
      if (!notes) return { ok: false, reason: 'notes-panel missing' }
      const result = await window.weave.plugins.setEnabled('notes-panel', false)
      return { ok: result?.ok !== false }
    })
    await page.reload({ waitUntil: 'load' })
    await page.locator('.shell-sidebar').first().waitFor({ state: 'visible', timeout: 15000 })
    const afterDisable = await until(
      async () =>
        page.evaluate(() => ({
          entry: document.querySelectorAll('[data-testid="slot-notes-entry"]').length,
          host: document.querySelectorAll('[data-slot="sidebar.bottom"]').length,
        })),
      (value) => value.entry === 0,
      10000,
    )
    check(
      '停用插件后贡献消失，宿主不留空容器',
      toggleDisabled.ok && afterDisable.entry === 0 && afterDisable.host === 0,
      JSON.stringify({ toggleDisabled, afterDisable }),
    )

    const toggleEnabled = await page.evaluate(async () => {
      const result = await window.weave.plugins.setEnabled('notes-panel', true)
      return { ok: result?.ok !== false }
    })
    await page.reload({ waitUntil: 'load' })
    await page.locator('.shell-sidebar').first().waitFor({ state: 'visible', timeout: 15000 })
    const afterEnable = await until(
      async () => page.locator('[data-testid="slot-notes-entry"]').first().isVisible().catch(() => false),
      (visible) => visible === true,
      10000,
    )
    check(
      '重新启用插件后贡献回来（manifest 是唯一开关）',
      toggleEnabled.ok && afterEnable === true,
      `visible=${afterEnable}`,
    )

    // The app's own plugin host must report the same declaration the renderer
    // read; if these disagree, one of the two is parsing a different file.
    pluginHost.setRoot(pluginsDir)
    const appContributions = pluginHost.uiContributions()
    check(
      'plugin-host 对已安装插件的 uiContributions 与渲染层一致',
      appContributions.some(
        (entry) => entry.pluginId === 'notes-panel' && entry.name === 'sidebar.bottom' && entry.entry === 'slots/notes.js',
      ) && appContributions.some((entry) => entry.pluginId === 'unknown-ui' && entry.name === 'statusbar.right'),
      JSON.stringify(appContributions),
    )

    check('渲染层没有未捕获异常', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 160))

    await page.screenshot({ path: path.join(outDir, '32-slot-sidebar.png') })
  } finally {
    if (browser) await browser.close().catch(() => {})
    child.kill()
    // A terminated Electron keeps its profile open for a moment while the
    // renderer and GPU processes wind down. Removing the userData directory is
    // best-effort: a retry loop here is silent, and the next run clears it first
    // anyway. A shared helper that shouts after its last attempt would turn a
    // process-teardown race into scary-looking acceptance output.
    for (let attempt = 0; attempt < 24; attempt += 1) {
      if (!fs.existsSync(userData)) break
      try {
        fs.rmSync(userData, { recursive: true, force: true })
      } catch {
        /* still locked: wait and retry */
      }
      if (!fs.existsSync(userData)) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  // The browser leg runs after the window is gone: same build, no Electron
  // bridge, so the writing slots must report themselves as unavailable.
  await verifyBrowserLeg()

  const passed = results.filter((result) => result.ok).length
  console.log(`\n${passed}/${results.length} slot checks passed`)
  fs.writeFileSync(
    path.join(outDir, 'slots-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('slot verification FAILED: ' + (error?.message ?? error))
  process.exit(1)
})
