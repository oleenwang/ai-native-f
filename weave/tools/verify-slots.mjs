// Acceptance for M7: Slot UI plugins (task-32).
//
// What is being proven, in the user's words: a plugin UI must live *inside* the
// host, not in an iframe, and it must be able to come and go without leaving
// anything behind.
//
//   1. plugin-host.cjs recognises and validates the `ui` declaration.
//   2. `<SlotHost name="sidebar.bottom">` really renders at the bottom of the
//      sidebar, between the group list and the staging area.
//   3. Contributions render in registration order, receive controlled props,
//      and a disposer removes them with no residue.
//   4. The notes contribution inherits theme tokens: change a `--wg-*` value and
//      its computed colour follows.
//   5. The manifest drives it: disable the plugin and its contribution is gone.
//   6. Unknown built-in entries (a manifest from a newer host) are skipped, not
//      crashed on — that is the honest limit of v1: manifests can only enable
//      contributions the host already ships, no external JS is loaded.
//
// Runs against the real Electron window over CDP, like verify-electron.mjs.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { removeDirWithRetry } from './test-utils.mjs'

const require = createRequire(import.meta.url)
const pluginHost = require('../electron/plugin-host.cjs')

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
 * 2. Source hygiene: slot components may only use var(--wg-*)
 * ------------------------------------------------------------------------ */

function verifySources() {
  const files = [
    path.join(weaveRoot, 'src', 'core', 'slots.ts'),
    path.join(weaveRoot, 'src', 'core', 'slot-providers.ts'),
    path.join(weaveRoot, 'src', 'components', 'SlotHost.tsx'),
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
  check('Slot 源码无字面色值（只用 var(--wg-*)）', offenders.length === 0, offenders.join(', ') || 'no hex/rgb/hsl')
}

/* --------------------------------------------------------------------------
 * 3. The running app
 * ------------------------------------------------------------------------ */

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)
  if (!fs.existsSync(distIndex)) {
    throw new Error('dist missing. Run: node node_modules/vite/bin/vite.js build')
  }

  verifyPluginHost()
  verifySources()

  const userData = path.join(outDir, '.slots-userdata')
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
      'Slot 清单：7 个第一版 slot 名',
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
    await new Promise((resolve) => setTimeout(resolve, 1200))
    try {
      removeDirWithRetry(userData)
    } catch {
      /* a locked file is harmless: the next run clears it first */
    }
  }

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
