// P1.1 acceptance: the Electron shell loads the real UI, keeps the renderer
// sandboxed, and the core interactions still work.
//
// Drives the app over CDP the same way P0.1 proved, so this checks the actual
// Electron window rather than a browser tab.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const repoRoot = path.resolve(weaveRoot, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const distIndex = path.join(weaveRoot, 'dist', 'index.html')
const outDir = path.join(weaveRoot, 'shots')
const PORT = Number(process.env.WEAVE_ELECTRON_PORT ?? 9444)

fs.mkdirSync(outDir, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function httpJson(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${PORT}${urlPath}`, { timeout: 3000 }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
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
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('devtools endpoint did not come up')
}

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)
  if (!fs.existsSync(distIndex)) {
    throw new Error(`dist missing. Run: node node_modules/vite/bin/vite.js build`)
  }

  const userData = path.join(here, '.electron-userdata')
  fs.rmSync(userData, { recursive: true, force: true })

  // The window must actually be shown: a hidden BrowserWindow produces no
  // compositor frames, and CDP screenshots then hang waiting for a paint.
  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE

  const child = spawn(electronExe, [mainEntry, `--remote-debugging-port=${PORT}`], {
    cwd: weaveRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => {
    const text = d.toString()
    if (text.includes('WEAVE_WINDOW_READY') || /Error/i.test(text)) process.stdout.write(`  [main] ${text}`)
  })
  child.stderr.on('data', (d) => {
    const text = d.toString()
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
      if (!page) await new Promise((r) => setTimeout(r, 300))
    }
    check('Electron window loads the built UI', Boolean(page), page ? page.url().slice(-40) : 'no page')
    if (!page) throw new Error('main window not found')

    await page.waitForTimeout(1200)

    // --- sandbox posture ------------------------------------------------
    const probe = await page.evaluate(() => ({
      hasRequire: typeof require !== 'undefined',
      hasProcess: typeof process !== 'undefined',
      hasWeaveBridge: typeof window.weave === 'object' && window.weave !== null,
      isElectronFlag: window.weave?.runtime?.isElectron === true,
      electronVersion: window.weave?.runtime?.versions?.electron ?? null,
    }))

    check('renderer cannot require()', probe.hasRequire === false)
    check('renderer cannot reach process', probe.hasProcess === false)
    check('preload bridge is present', probe.hasWeaveBridge && probe.isElectronFlag, `electron=${probe.electronVersion}`)

    // --- the UI actually rendered ---------------------------------------
    check('nav tree rendered', (await page.locator('.navtree__item').count()) > 0)
    const rows = await page.locator('.filerow').count()
    check('file pane rendered', rows > 0, `${rows} rows`)
    check('assistant panel rendered', (await page.locator('.assistant').count()) > 0)

    // --- P1.3: the panes read the real disk, not the mock ---------------
    const panePath = await page.evaluate(() => {
      const title = document.querySelector('.pane__title')?.getAttribute('title') ?? ''
      return title
    })
    check(
      'pane opened a real directory (not the mock tree)',
      Boolean(panePath) && !panePath.toLowerCase().includes('demo'),
      panePath,
    )

    const realListing = await page.evaluate(async () => {
      const roots = await window.weave.fs.roots()
      const home = roots.find((r) => /Users|home/i.test(r)) ?? roots[0]
      const result = await window.weave.fs.list(home)
      return { home, ok: result.ok, count: result.entries?.length ?? 0, sample: result.entries?.[0]?.name ?? null }
    })
    check(
      'IPC lists a real directory',
      realListing.ok && realListing.count > 0,
      `${realListing.count} entries in ${realListing.home} (first: ${realListing.sample})`,
    )

    const escape = await page.evaluate(async () => {
      // A drive that is not in the allowlist must be refused.
      const result = await window.weave.fs.list('Z:\\definitely-not-allowed')
      return { ok: result.ok, error: result.error ?? null }
    })
    check('paths outside the allowlist are refused', escape.ok === false, escape.error ?? '')

    await page.screenshot({ path: path.join(outDir, '20-electron-shell.png') })

    // --- F2: a real .url file opens in place, inside Electron -----------
    // The panes now show real disk, so build a fixture directory rather than
    // relying on the browser mock tree.
    const fixtureDir = path.join(userData, 'f2-fixture')
    fs.mkdirSync(fixtureDir, { recursive: true })
    fs.writeFileSync(
      path.join(fixtureDir, 'example.url'),
      '[InternetShortcut]\r\nURL=https://example.com/\r\n',
      'utf8',
    )

    await page.locator('.location__crumb', { hasText: '✎' }).first().click()
    const addressInput = page.locator('.location__input').first()
    await addressInput.fill(fixtureDir)
    await addressInput.press('Enter')
    await page.waitForTimeout(900)

    const urlRow = page.locator('.filerow', { hasText: 'example.url' }).first()
    const hadUrlRow = (await urlRow.count()) > 0
    check('F2 real .url file visible in Electron', hadUrlRow)

    if (hadUrlRow) {
      const panesBefore = await page.locator('.pane').count()
      await urlRow.dblclick()
      await page.waitForTimeout(1800)
      const panesAfter = await page.locator('.pane').count()
      const webPanes = await page.locator('.webpane__frame, .webpane__placeholder').count()
      check(
        'F2 website opens in place in Electron',
        panesBefore === panesAfter && webPanes > 0,
        `panes ${panesBefore}->${panesAfter}, web ${webPanes}`,
      )
      await page.screenshot({ path: path.join(outDir, '21-electron-web-pane.png') })
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    child.kill()
    await new Promise((r) => setTimeout(r, 1200))
  }

  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} electron checks passed`)
  fs.writeFileSync(
    path.join(outDir, 'electron-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('P1.1 FAILED: ' + error.message)
  process.exit(1)
})
