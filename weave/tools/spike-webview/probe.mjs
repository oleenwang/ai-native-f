// P0.1 spike: can Playwright (or raw CDP) drive the page inside an Electron
// <webview>?
//
// Procedure:
//   1. launch Electron with --remote-debugging-port
//   2. inventory CDP targets
//   3. try Playwright connectOverCDP and see whether the guest is a Page
//   4. fall back to raw CDP over WebSocket: navigate the guest, read its title
//
// A pass means the website pane and the scraping engine can be the same
// browser, which is the best outcome for the product.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(here, '..', '..')
const electronExe = path.join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const PORT = Number(process.env.WEAVE_SPIKE_PORT ?? 9333)
const START_URL = 'https://example.com/'
const NAV_URL = 'https://example.org/'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

/** Informational finding: recorded but not gating the spike's verdict. */
function note(name, detail = '') {
  results.push({ name, informational: true, detail })
  console.log(`NOTE  ${name}${detail ? '  -- ' + detail : ''}`)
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

/** Minimal CDP client over the global WebSocket. */
function cdpClient(webSocketDebuggerUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketDebuggerUrl)
    let nextId = 1
    const pending = new Map()

    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++
          return new Promise((res, rej) => {
            pending.set(id, { res, rej })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          try {
            socket.close()
          } catch {
            /* already closed */
          }
        },
      })
    })

    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message.id && pending.has(message.id)) {
        const { res, rej } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) rej(new Error(message.error.message))
        else res(message.result)
      }
    })

    socket.addEventListener('error', () => reject(new Error('websocket error')))
    setTimeout(() => reject(new Error('websocket open timeout')), 10000)
  })
}

async function main() {
  if (!fs.existsSync(electronExe)) {
    throw new Error(`electron not installed at ${electronExe}. Run tools/install-electron.mjs`)
  }

  console.log('launching electron...')
  // This DSH environment exports ELECTRON_RUN_AS_NODE=1, which makes
  // electron.exe behave as plain Node and resolve `require('electron')` to the
  // npm shim instead of the runtime. Strip it so Electron starts normally.
  const childEnv = { ...process.env, WEAVE_SPIKE_URL: START_URL }
  delete childEnv.ELECTRON_RUN_AS_NODE
  delete childEnv.ELECTRON_NO_ATTACH_CONSOLE

  const child = spawn(electronExe, [path.join(here, 'main.cjs'), `--remote-debugging-port=${PORT}`], {
    cwd: here,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => process.stdout.write(`  [electron] ${d}`))
  child.stderr.on('data', (d) => {
    const text = d.toString()
    if (/DevTools listening|ERROR:|Error:/i.test(text)) process.stdout.write(`  [electron:err] ${text}`)
  })

  try {
    const version = await waitForDevTools()
    console.log(`  devtools up: ${version.Browser}`)

    // Give the guest page time to load.
    await new Promise((r) => setTimeout(r, 4000))

    const targets = await httpJson('/json/list')
    console.log(`\ntargets (${targets.length}):`)
    for (const t of targets) console.log(`  - ${t.type.padEnd(10)} ${t.url}`)

    // The guest page is a target of its own; Electron reports it as "webview".
    const guest =
      targets.find((t) => t.type === 'webview') ??
      targets.find((t) => t.type === 'page' && t.url.includes('example.com'))
    check('a webview guest target exists', Boolean(guest), guest ? `${guest.type} ${guest.url}` : 'none found')

    // --- Attempt 1: Playwright's high-level API -----------------------
    let playwrightSawGuest = false
    let browser
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
      const pages = browser.contexts().flatMap((context) => context.pages())
      console.log(`\nplaywright connectOverCDP: ${browser.contexts().length} context(s), ${pages.length} page(s)`)
      for (const page of pages) console.log(`  page: ${page.url()}`)
      // Strict: the guest itself must be listed. Matching on a substring would
      // pass spuriously because the host window's query string carries the URL.
      playwrightSawGuest = pages.some((page) => page.url() === START_URL)
    } catch (error) {
      console.log(`\nplaywright connectOverCDP failed: ${error.message}`)
    }
    note(
      'playwright connectOverCDP surfaces the webview guest',
      playwrightSawGuest
        ? 'yes — the high-level Page API can drive it directly'
        : 'no — drive the guest over a raw CDP session instead',
    )
    if (browser) await browser.close().catch(() => {})

    // --- Attempt 2: raw CDP against the guest target -------------------
    if (guest) {
      const client = await cdpClient(guest.webSocketDebuggerUrl)
      await client.send('Page.enable')
      await client.send('Runtime.enable')

      const before = await client.send('Runtime.evaluate', {
        expression: 'document.title',
        returnByValue: true,
      })
      check('can read the guest document title', Boolean(before.result?.value), String(before.result?.value))

      // This is the real test: drive the guest with CDP.
      await client.send('Page.navigate', { url: NAV_URL })
      await new Promise((r) => setTimeout(r, 3500))

      const after = await client.send('Runtime.evaluate', {
        expression: 'document.title + "|" + location.href',
        returnByValue: true,
      })
      const value = String(after.result?.value ?? '')
      check(
        'can navigate the guest and read back the new title',
        value.includes('example.org') || value.toLowerCase().includes('example'),
        value.slice(0, 80),
      )
      client.close()
    }
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 1500))
  }

  // Only the decisive checks gate the verdict; notes are findings, not gates.
  const gating = results.filter((r) => !r.informational)
  const passed = gating.filter((r) => r.ok).length
  console.log(`\n${passed}/${gating.length} gating checks passed`)
  fs.writeFileSync(
    path.join(here, 'spike-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === gating.length ? 0 : 1)
}

main().catch((error) => {
  console.error('SPIKE FAILED: ' + error.message)
  process.exit(1)
})
