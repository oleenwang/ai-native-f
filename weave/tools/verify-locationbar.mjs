// Acceptance for the address bar (task-23).
//
// The user's complaint that started this work was "there is no place to type a
// web address; do I have to go through edit mode?", so the checks below are
// about the input itself: it is always there, it navigates paths, it turns
// free text into a file search, and Escape puts the old value back.
//
// Drives the real Electron window over CDP, the same way verify-electron.mjs
// does, so this proves the shell behaviour rather than a browser tab.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { removeDirWithRetry } from './test-utils.mjs'
import { userDataPath } from './suite-env.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const distIndex = path.join(weaveRoot, 'dist', 'index.html')
const outDir = path.join(weaveRoot, 'shots')
// A port of its own: other verification scripts may be running in parallel.
const PORT = Number(process.env.WEAVE_LOCATIONBAR_PORT ?? 9466)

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
async function until(read, ok, timeoutMs = 8000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  let value
  while (Date.now() < deadline) {
    value = await read()
    if (ok(value)) return value
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return value
}

function normalizePath(value) {
  return String(value ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)
  if (!fs.existsSync(distIndex)) {
    throw new Error(`dist missing. Run: node node_modules/vite/bin/vite.js build`)
  }

  // Under shots/ so a leftover directory can never become an untracked file;
  // shots/ is build artifacts and already ignored.
  const userData = userDataPath(outDir, '.locationbar-userdata')
  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  // A real tree with names that only the search can find from its parent:
  // the walk must recurse into `sub/` to see the third hit.
  const fixture = path.join(userData, 'search-fixture')
  fs.mkdirSync(path.join(fixture, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(fixture, 'alpha-report.txt'), 'alpha report\n', 'utf8')
  fs.writeFileSync(path.join(fixture, 'alpha-notes.md'), '# alpha notes\n', 'utf8')
  fs.writeFileSync(path.join(fixture, 'beta.txt'), 'beta\n', 'utf8')
  fs.writeFileSync(path.join(fixture, 'sub', 'alpha-deep.txt'), 'deep alpha\n', 'utf8')

  // The window must actually be shown: a hidden BrowserWindow produces no
  // compositor frames and screenshots then hang waiting for a paint.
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
    if (!page) throw new Error('main window not found')
    console.log(`  window loaded: ...${page.url().slice(-40)}`)

    const input = page.locator('input.location__input').first()
    await input.waitFor({ state: 'visible', timeout: 15000 })

    // --- 1. the field itself ---------------------------------------------
    // Always an <input>: no breadcrumb, no pencil, no click-to-edit step.
    const bar = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input.location__input')]
      const visible = inputs.filter((el) => el.offsetParent !== null && el.getBoundingClientRect().width > 40)
      return {
        inputs: inputs.length,
        visible: visible.length,
        crumbs: document.querySelectorAll('.location__crumb').length,
        pencils: [...document.querySelectorAll('.location *')].filter((el) => /✎/.test(el.textContent ?? '')).length,
        value: inputs[0]?.value ?? '',
      }
    })
    check(
      '地址栏是常驻 input（不是面包屑 + 铅笔）',
      bar.inputs >= 1 && bar.visible >= 1 && bar.crumbs === 0 && bar.pencils === 0,
      `input=${bar.inputs} visible=${bar.visible} crumbs=${bar.crumbs} pencils=${bar.pencils}`,
    )

    // --- 2. a typed path navigates ---------------------------------------
    await input.click()
    await input.fill(fixture)
    await input.press('Enter')
    const listing = await until(
      async () => page.locator('.filerow__name').allTextContents(),
      (names) => names.includes('alpha-report.txt'),
    )
    const valueAfterNav = await input.inputValue()
    check(
      '输入路径回车 → 导航到该目录',
      normalizePath(valueAfterNav) === normalizePath(fixture) && listing.includes('alpha-report.txt'),
      `${valueAfterNav} | rows=${listing.join(',')}`,
    )

    // --- 3. free text searches the current folder ------------------------
    await input.click()
    await input.fill('alpha')
    const hint = await page.locator('[data-testid="location-search-hint"]').isVisible().catch(() => false)
    await input.press('Enter')
    const hits = await until(
      async () => page.locator('.filerow__name').allTextContents(),
      (names) => names.length > 0 && names.every((name) => /alpha/i.test(name)),
    )
    const stateText = await until(
      async () => (await page.locator('[data-testid="location-search-state"]').textContent().catch(() => '')) ?? '',
      (text) => /结果|搜索中/.test(text),
    )
    check(
      '非路径文本回车 → 触发搜索且结果非空（含子目录）',
      hint && hits.length === 3 && hits.every((name) => /alpha/i.test(name)),
      `hint=${hint} hits=${hits.join(',')} state=${stateText.trim()}`,
    )

    await page.screenshot({ path: path.join(outDir, '30-locationbar-search.png') })

    // --- 4. Escape restores the location, it does not navigate -----------
    await input.click()
    await input.fill('definitely-not-a-path-or-host')
    await input.press('Escape')
    await page.waitForTimeout(400)
    const valueAfterEscape = await input.inputValue()
    const rowsAfterEscape = await page.locator('.filerow__name').allTextContents()
    check(
      'Escape 还原当前地址（不导航、不清空结果）',
      normalizePath(valueAfterEscape) === normalizePath(fixture) &&
        rowsAfterEscape.filter((name) => /alpha/i.test(name)).length === 3,
      `${valueAfterEscape} | rows=${rowsAfterEscape.join(',')}`,
    )

    // --- 5. the result set is a per-pane mode that can be left ------------
    const exit = page.locator('[data-testid="location-search-exit"]')
    const canExit = (await exit.count()) > 0
    if (canExit) await exit.click()
    const cleared = await until(
      async () => page.locator('.filerow__name').allTextContents(),
      (names) => names.includes('beta.txt'),
    )
    check(
      '退出搜索结果 → 回到目录列表',
      canExit && cleared.includes('beta.txt') && cleared.includes('alpha-report.txt'),
      `exit=${canExit} rows=${cleared.join(',')}`,
    )
  } finally {
    if (browser) await browser.close().catch(() => {})
    child.kill()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    // The fixture tree is throwaway; leaving it behind would show up as an
    // untracked directory in the repo root.
    try {
      removeDirWithRetry(userData)
    } catch {
      /* a locked file is harmless: the next run clears it first */
    }
  }

  const passed = results.filter((result) => result.ok).length
  console.log(`\n${passed}/${results.length} location bar checks passed`)
  fs.writeFileSync(
    path.join(outDir, 'locationbar-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('location bar verification FAILED: ' + (error?.message ?? error))
  process.exit(1)
})
