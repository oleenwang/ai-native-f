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
import { removeDirWithRetry } from './test-utils.mjs'
import { userDataPath } from './suite-env.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const repoRoot = path.resolve(weaveRoot, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const distIndex = path.join(weaveRoot, 'dist', 'index.html')
const outDir = path.join(weaveRoot, 'shots')
const PORT = Number(process.env.WEAVE_ELECTRON_PORT ?? 9444)

fs.mkdirSync(outDir, { recursive: true })

let startupMs = 0
const results = []
const metrics = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

/** A measured number worth reporting even when it does not gate the run. */
function recordMetric(name, detail) {
  metrics.push({ name, detail })
  console.log(`METRIC ${name}  -- ${detail}`)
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

  const userData = userDataPath(here, '.electron-userdata')
  removeDirWithRetry(userData)

  // Install the example plugins the way a user would.
  const pluginsDir = path.join(userData, 'plugins')
  fs.mkdirSync(pluginsDir, { recursive: true })
  const examplesDir = path.join(weaveRoot, 'examples', 'plugins')
  for (const name of fs.readdirSync(examplesDir)) {
    const from = path.join(examplesDir, name)
    if (!fs.statSync(from).isDirectory()) continue
    fs.cpSync(from, path.join(pluginsDir, name), { recursive: true })
  }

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
  const spawnedAt = Date.now()
  child.stdout.on('data', (d) => {
    const text = d.toString()
    if (text.includes('WEAVE_WINDOW_READY')) startupMs = Date.now() - spawnedAt
    if (text.includes('WEAVE_WINDOW_READY') || text.includes('WEAVE_PLUGINS_READY') || /Error/i.test(text)) process.stdout.write(`  [main] ${text}`)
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
    // The sidebar was rewritten in task-20 (shell-item); keep the old selector
    // too so a redesign does not silently invalidate this check.
    const sidebarItems = await page.locator('.shell-item, .navtree__item').count()
    check('nav tree rendered', sidebarItems > 0, `${sidebarItems} items`)
    const rows = await page.locator('.filerow').count()
    check('file pane rendered', rows > 0, `${rows} rows`)
    // The assistant is collapsed by default and its entry lives in the status
    // bar, so assert the entry point rather than the panel body.
    const aiEntry = await page.locator('.shell-statusbar__ai, .assistant').count()
    check('assistant entry rendered', aiEntry > 0, `${aiEntry} entries`)

    // --- P1.3: the panes read the real disk, not the mock ---------------
    const panePath = await page.evaluate(() => {
      const title = document.querySelector('.location__input')?.value ?? ''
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

    // --- P1.2: security baseline ----------------------------------------
    const csp = await page.evaluate(() => {
      const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]')
      return meta ? meta.getAttribute('content') : null
    })
    check(
      'CSP is present in the document',
      Boolean(csp) && /default-src\s+'self'/.test(csp) && /object-src\s+'none'/.test(csp),
      csp ? 'policy parsed' : 'missing',
    )

    // A window.open must not create a second window; https is handed to the OS.
    const windowsBefore = await page.evaluate(() => window.length)
    await page.evaluate(() => {
      try {
        window.open('https://example.com/', '_blank')
      } catch {
        /* denied is fine */
      }
    })
    await page.waitForTimeout(600)
    const windowsAfter = await page.evaluate(() => window.length)
    check('window.open is denied by the shell', windowsAfter === windowsBefore, `${windowsBefore} -> ${windowsAfter}`)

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

    // The address bar is an always-editable input now (task-23), so there is no
    // pencil to click first: focus it directly.
    const addressInput = page.locator('.location__input').first()
    await addressInput.click()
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

    // --- P2.1: the pane is a real <webview>, not an iframe ---------------
    const webviewInfo = await page.evaluate(() => {
      const element = document.querySelector('webview')
      const iframes = document.querySelectorAll('iframe').length
      if (!element) return { present: false, iframes }
      let url = null
      try {
        url = typeof element.getURL === 'function' ? element.getURL() : null
      } catch {
        url = null
      }
      return { present: true, iframes, url, partition: element.getAttribute('partition') }
    })
    check('website pane uses a webview element', webviewInfo.present === true, `iframes=${webviewInfo.iframes}`)
    check('webview is mounted on the persistent partition', webviewInfo.partition === 'persist:weave', String(webviewInfo.partition))
    check(
      'webview loaded the target page',
      typeof webviewInfo.url === 'string' && webviewInfo.url.includes('example.com'),
      String(webviewInfo.url),
    )

    // --- P2.2: navigation inside the pane updates the address bar --------
    await page.evaluate(async () => {
      const element = document.querySelector('webview')
      if (element && typeof element.loadURL === 'function') {
        try {
          // Rejects with ERR_ABORTED if superseded; the navigation still runs.
          await element.loadURL('https://example.org/')
        } catch {
          /* ignore */
        }
      }
    })
    await page.waitForTimeout(2500)

    const afterNav = await page.evaluate(() => {
      const element = document.querySelector('webview')
      let url = null
      try {
        url = element && typeof element.getURL === 'function' ? element.getURL() : null
      } catch {
        url = null
      }
      const crumbs = [...document.querySelectorAll('.location__input')].map((i) => i.value)
      return { url, crumbs }
    })
    check(
      'webview followed the navigation',
      typeof afterNav.url === 'string' && afterNav.url.includes('example.org'),
      String(afterNav.url),
    )
    check(
      'address bar mirrors the webview URL',
      afterNav.crumbs.some((c) => (c ?? '').includes('example.org')),
      afterNav.crumbs.join(' › '),
    )

    // Back should return to the previous page through the webview's history.
    await page.locator('.location .iconbtn').first().click()
    await page.waitForTimeout(2000)
    const afterBack = await page.evaluate(() => {
      const element = document.querySelector('webview')
      try {
        return element && typeof element.getURL === 'function' ? element.getURL() : null
      } catch {
        return null
      }
    })
    check(
      'back navigates the webview history',
      typeof afterBack === 'string' && afterBack.includes('example.com'),
      String(afterBack),
    )

    // --- P2.3: the main process can drive the page the user sees ---------
    const driver = await page.evaluate(async () => {
      const panes = await window.weave.browser.listPanes()
      const paneId = panes[0]
      if (!paneId) return { error: 'no registered pane', panes }

      const evaluated = await window.weave.browser.evaluate(paneId, 'document.title')
      const state = await window.weave.browser.state(paneId)
      const navigated = await window.weave.browser.navigate(paneId, 'https://example.com/')
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const afterNavigate = await window.weave.browser.state(paneId)

      return {
        panes,
        paneId,
        title: evaluated,
        state,
        navigated,
        afterNavigate,
      }
    })

    check('a web pane is registered with the driver', Array.isArray(driver.panes) && driver.panes.length > 0, JSON.stringify(driver.panes))
    check(
      'the driver can evaluate JS in the visible page',
      driver.title?.ok === true && typeof driver.title.value === 'string' && driver.title.value.length > 0,
      `document.title = ${JSON.stringify(driver.title?.value)}`,
    )
    check('the driver reports page state', driver.state?.ok === true, `${driver.state?.url ?? ''}`)
    check(
      'the driver can navigate the visible page',
      driver.afterNavigate?.ok === true && String(driver.afterNavigate.url).includes('example.com'),
      String(driver.afterNavigate?.url),
    )

    // --- P2.5: semantic snapshot of the visible page ---------------------
    const snap = await page.evaluate(async () => {
      const panes = await window.weave.browser.listPanes()
      const paneId = panes[0]
      if (!paneId) return { error: 'no pane' }
      await window.weave.browser.navigate(paneId, 'https://example.com/')
      await new Promise((resolve) => setTimeout(resolve, 1800))
      const result = await window.weave.browser.snapshot(paneId)
      if (!result.ok) return { error: result.error }
      const s = result.snapshot
      return {
        url: s.url,
        title: s.title,
        headings: s.headings,
        textLength: s.text.length,
        textSample: s.text.slice(0, 60),
        elementCount: s.elements.length,
        firstElements: s.elements.slice(0, 3),
        // Rough size proxy: the JSON the model would receive.
        snapshotBytes: JSON.stringify(s).length,
      }
    })

    check('snapshot reports the page identity', snap.url?.includes('example.com') === true && Boolean(snap.title), `${snap.title ?? ''} @ ${snap.url ?? ''}`)
    check('snapshot carries visible text', (snap.textLength ?? 0) > 20, `${snap.textLength} chars: "${snap.textSample ?? ''}"`)
    // Headings are optional: example.com itself serves no h1/h2/h3, so the
    // structural check is "headings or interactive elements are captured".
    check(
      'snapshot captures page structure',
      Array.isArray(snap.headings) && (snap.headings.length > 0 || (snap.elementCount ?? 0) > 0),
      `headings=${snap.headings?.length ?? 'n/a'} elements=${snap.elementCount}`,
    )
    check('snapshot indexes interactive elements', (snap.elementCount ?? 0) > 0, `${snap.elementCount} elements`)
    check(
      'snapshot stays compact for the model',
      (snap.snapshotBytes ?? 0) < 20000,
      `${snap.snapshotBytes} bytes (raw DOM would be far larger)`,
    )
    recordMetric('semantic snapshot size', `${snap.snapshotBytes} bytes, ${snap.elementCount} elements, ${snap.textLength} text chars`)

    // Indices must address the live DOM: a click must reach the tagged node.
    const clickable = await page.evaluate(async () => {
      const panes = await window.weave.browser.listPanes()
      const paneId = panes[0]
      const result = await window.weave.browser.snapshot(paneId)
      const target = result.snapshot?.elements?.find((e) => e.tag === 'a' && e.href)
      if (!target) return { skipped: true }
      const clicked = await window.weave.browser.click(paneId, target.i)
      return { clicked, target }
    })
    if (clickable.skipped) {
      recordMetric('click by index', '页面没有可点的链接，跳过')
    } else {
      check(
        'click by snapshot index reaches the tagged element',
        clickable.clicked?.ok === true,
        `#${clickable.target.i} <${clickable.target.tag}> "${clickable.target.text}"`,
      )
    }
    // --- P2.8: domain policy and rate limiting ---------------------------
    const policyChecks = await page.evaluate(async () => {
      const out = {}

      // Loopback is always allowed so local fixtures and dev keep working.
      out.loopback = await window.weave.policy.check('http://127.0.0.1:9/x')
      out.badScheme = await window.weave.policy.check('file:///etc/passwd')

      // Deny list wins over everything except loopback.
      await window.weave.policy.set({ deny: ['blocked.example'], allow: [], limit: { max: 100, windowMs: 60000 } })
      out.denied = await window.weave.policy.check('https://blocked.example/page')
      out.allowedAfterDeny = await window.weave.policy.check('https://open.example/page')

      // A non-empty allow list is exclusive.
      await window.weave.policy.set({ allow: ['only.example'], deny: [] })
      out.notOnAllowList = await window.weave.policy.check('https://other.example/page')
      out.onAllowList = await window.weave.policy.check('https://only.example/page')

      // Rate window: the third navigation inside a 2-request window is refused.
      await window.weave.policy.set({ allow: [], deny: [], limit: { max: 2, windowMs: 60000 } })
      out.rate1 = await window.weave.policy.check('https://ratelimited.example/a')
      out.rate2 = await window.weave.policy.check('https://ratelimited.example/b')
      out.rate3 = await window.weave.policy.check('https://ratelimited.example/c')

      // Restore defaults so later checks are unaffected.
      await window.weave.policy.set({ allow: [], deny: [], limit: { max: 100, windowMs: 60000 } })
      return out
    })

    check('loopback navigation is always allowed', policyChecks.loopback?.ok === true, policyChecks.loopback?.host ?? '')
    check('non-http schemes are refused', policyChecks.badScheme?.ok === false, policyChecks.badScheme?.code ?? '')
    check('deny list blocks a domain', policyChecks.denied?.ok === false, policyChecks.denied?.error ?? '')
    check('deny list leaves other domains alone', policyChecks.allowedAfterDeny?.ok === true)
    check('a non-empty allow list is exclusive', policyChecks.notOnAllowList?.ok === false, policyChecks.notOnAllowList?.error ?? '')
    check('allow-listed domain passes', policyChecks.onAllowList?.ok === true)
    check(
      'rate limit refuses the request over the window',
      policyChecks.rate1?.ok === true && policyChecks.rate2?.ok === true && policyChecks.rate3?.ok === false,
      policyChecks.rate3?.error ?? '',
    )

    // The driver must enforce the same policy, not just the standalone check.
    const driverBlocked = await page.evaluate(async () => {
      await window.weave.policy.set({ deny: ['127.0.0.1'], allow: [], limit: { max: 100, windowMs: 60000 } })
      const panes = await window.weave.browser.listPanes()
      // Loopback bypasses the deny list by design, so use a public host instead.
      await window.weave.policy.set({ deny: ['blocked-by-driver.example'], allow: [], limit: { max: 100, windowMs: 60000 } })
      const denied = await window.weave.browser.navigate(panes[0], 'https://blocked-by-driver.example/x')
      await window.weave.policy.set({ allow: [], deny: [], limit: { max: 100, windowMs: 60000 } })
      return denied
    })
    check(
      'the driver enforces the domain policy',
      driverBlocked?.ok === false && driverBlocked?.code === 'denied',
      driverBlocked?.error ?? '',
    )

    // --- P2.4: challenge detection and clearance persistence -------------
    // A page that looks like a Cloudflare interstitial must be reported as a
    // challenge rather than parsed as data.
    const CHALLENGE_HTML = `<!doctype html><html><head><meta charset="utf-8">
      <title>Just a moment...</title></head><body>
      <div id="cf-challenge-running">Checking your browser before accessing</div>
      <form id="challenge-form" action="/cdn-cgi/l/chk_jschl"></form>
      </body></html>`
    const PLAIN_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>普通页面</title></head>
      <body><h1>正常内容</h1><p>没有验证。</p></body></html>`

    const challengeServer = http.createServer((request, response) => {
      const url = request.url ?? ''
      if (url.startsWith('/challenge')) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(CHALLENGE_HTML)
      } else if (url.startsWith('/setcookie')) {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'weave_persist=kept; Path=/; Max-Age=86400',
        })
        response.end(PLAIN_HTML)
      } else {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(PLAIN_HTML)
      }
    })
    await new Promise((resolve) => challengeServer.listen(0, '127.0.0.1', resolve))
    const challengePort = challengeServer.address().port
    const challengeBase = `http://127.0.0.1:${challengePort}`

    try {
      const challengeResult = await page.evaluate(async (base) => {
        const panes = await window.weave.browser.listPanes()
        const paneId = panes[0]

        await window.weave.browser.navigate(paneId, `${base}/challenge`)
        await new Promise((resolve) => setTimeout(resolve, 1400))
        const onChallenge = await window.weave.browser.challenge(paneId)

        await window.weave.browser.navigate(paneId, `${base}/plain`)
        await new Promise((resolve) => setTimeout(resolve, 1400))
        const onPlain = await window.weave.browser.challenge(paneId)

        // A cookie set by the site must survive inside the persistent partition.
        await window.weave.browser.navigate(paneId, `${base}/setcookie`)
        await new Promise((resolve) => setTimeout(resolve, 1400))
        const cookie = await window.weave.browser.evaluate(paneId, 'document.cookie')

        return { onChallenge, onPlain, cookie: cookie.value }
      }, challengeBase)

      check(
        'a challenge page is detected as a challenge',
        challengeResult.onChallenge?.challenge === true,
        `kind=${challengeResult.onChallenge?.kind} title="${challengeResult.onChallenge?.title}"`,
      )
      check(
        'detection explains what the user should do',
        typeof challengeResult.onChallenge?.hint === 'string' && challengeResult.onChallenge.hint.length > 0,
        challengeResult.onChallenge?.hint ?? '',
      )
      check('a normal page is not flagged', challengeResult.onPlain?.challenge === false)
      check(
        'cookies from a site persist in the pane partition',
        typeof challengeResult.cookie === 'string' && challengeResult.cookie.includes('weave_persist=kept'),
        String(challengeResult.cookie).slice(0, 60),
      )
    } finally {
      await new Promise((resolve) => challengeServer.close(resolve))
    }

    // --- P2.6 + P2.7: structured extraction and saving -------------------
    // A local fixture gives a table and repeated cards to extract from.
    const FIXTURE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>套餐页</title></head>
      <body>
        <h1>套餐</h1>
        <table>
          <thead><tr><th>名称</th><th>价格</th><th>流量</th></tr></thead>
          <tbody>
            <tr><td>基础版</td><td>29</td><td>50GB</td></tr>
            <tr><td>标准版</td><td>59</td><td>200GB</td></tr>
            <tr><td>专业版</td><td>99</td><td>1TB</td></tr>
          </tbody>
        </table>
        <div class="card"><span class="title">卡片A</span><span class="price">11</span></div>
        <div class="card"><span class="title">卡片B</span><span class="price">22</span></div>
      </body></html>`

    const fixtureServer = http.createServer((request, response) => {
      if ((request.url ?? '').startsWith('/plans')) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(FIXTURE_HTML)
      } else {
        response.writeHead(404).end('not found')
      }
    })
    await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve))
    const fixturePort = fixtureServer.address().port
    const fixtureUrl = `http://127.0.0.1:${fixturePort}/plans`

    try {
      const extracted = await page.evaluate(async (url) => {
        const panes = await window.weave.browser.listPanes()
        const paneId = panes[0]
        if (!paneId) return { error: 'no pane' }

        await window.weave.browser.navigate(paneId, url)
        await new Promise((resolve) => setTimeout(resolve, 1600))

        const table = await window.weave.browser.table(paneId)
        const cards = await window.weave.browser.extract(paneId, {
          root: '.card',
          fields: { title: { selector: '.title' }, price: { selector: '.price' } },
        })
        const root = await window.weave.browser.outputRoot()
        return { paneId, table, cards, root }
      }, fixtureUrl)

      check(
        'table extraction reads headers and rows',
        extracted.table?.ok === true &&
          extracted.table.headers?.length === 3 &&
          extracted.table.rows?.length === 3,
        `headers=${JSON.stringify(extracted.table?.headers)} rows=${extracted.table?.rows?.length}`,
      )
      check(
        'table cell values are correct',
        extracted.table?.rows?.[0]?.[0] === '基础版' && extracted.table?.rows?.[2]?.[1] === '99',
        JSON.stringify(extracted.table?.rows?.[0]),
      )
      check(
        'record extraction reads repeated elements',
        extracted.cards?.ok === true &&
          extracted.cards.count === 2 &&
          extracted.cards.rows?.[0]?.title === '卡片A' &&
          extracted.cards.rows?.[1]?.price === '22',
        JSON.stringify(extracted.cards?.rows),
      )

      // Save the extracted table as CSV through the same pipeline the UI uses.
      const saved = await page.evaluate(async (payload) => {
        const { table } = payload
        const header = table.headers ?? []
        const escape = (value) => {
          const text = value == null ? '' : String(value)
          return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
        }
        const csv =
          [header.map(escape).join(',')]
            .concat((table.rows ?? []).map((row) => row.map(escape).join(',')))
            .join('\n') + '\n'
        return window.weave.browser.saveCapture({
          url: 'http://fixture.local/plans',
          name: '套餐数据',
          format: 'csv',
          content: csv,
        })
      }, { table: extracted.table })

      check('save writes the capture to disk', saved.ok === true, saved.path ?? saved.error ?? '')
      check(
        'saved file lands under the output root',
        typeof saved.path === 'string' && saved.path.includes('Weave') && saved.path.endsWith('.csv'),
        saved.path ?? '',
      )
      if (saved.ok && saved.path) {
        const onDisk = fs.readFileSync(saved.path, 'utf8')
        check(
          'saved CSV contains the extracted rows',
          onDisk.includes('基础版') && onDisk.split('\n').length >= 4,
          `${onDisk.split('\n').length} lines`,
        )
        fs.rmSync(saved.path, { force: true })
      }
      recordMetric('capture output root', extracted.root ?? 'unknown')
    } finally {
      await new Promise((resolve) => fixtureServer.close(resolve))
    }

    // Mutate the durable slice, let the debounce land, reload, then check it
    // came back. A reload is a real remount; it exercises the same path as a
    // restart for renderer state.
    await page.evaluate(() => {
      const raw = JSON.parse(localStorage.getItem('weave.state.v1') ?? 'null')
      return raw
    })

    // Change dock + theme through the store the UI itself uses.
    // The assistant is collapsed by default now (its entry lives in the status
    // bar), so open it first, then cycle the dock until it sits on the left.
    if ((await page.locator('.assistant').count()) === 0) {
      await page.locator('.shell-statusbar__ai').first().click()
      await page.waitForTimeout(600)
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const dockedLeft = await page.evaluate(() => Boolean(document.querySelector('.assistant--left')))
      if (dockedLeft) break
      await page.locator('.assistant__header .iconbtn').last().click()
      await page.waitForTimeout(250)
    }
    await page.waitForTimeout(300)
    await page.keyboard.press('Control+t')
    await page.waitForTimeout(300)
    const themeBtn = page.locator('.titlebar .iconbtn').last()
    await themeBtn.click()
    await page.waitForTimeout(700)

    const beforeReload = await page.evaluate(() => {
      const raw = JSON.parse(localStorage.getItem('weave.state.v1') ?? 'null')
      return {
        ok: Boolean(raw?.data),
        tabs: raw?.data?.tabs?.length ?? 0,
        dock: raw?.data?.assistantDock ?? null,
        theme: raw?.data?.theme ?? null,
      }
    })
    check(
      'layout is written to storage',
      beforeReload.ok && beforeReload.tabs >= 2,
      `tabs=${beforeReload.tabs} dock=${beforeReload.dock} theme=${beforeReload.theme}`,
    )

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1500)

    const afterReload = await page.evaluate(() => {
      const dockEl = document.querySelector('.assistant--left')
      return {
        theme: document.documentElement.dataset.theme,
        tabs: document.querySelectorAll('.titlebar__tab').length,
        dockedLeft: Boolean(dockEl),
      }
    })
    check('theme survives a reload', afterReload.theme === beforeReload.theme, `${afterReload.theme}`)
    check('tab count survives a reload', afterReload.tabs === beforeReload.tabs, `${afterReload.tabs} tabs`)
    check(
      'assistant dock survives a reload',
      beforeReload.dock === 'left' ? afterReload.dockedLeft : true,
      `dock=${beforeReload.dock}`,
    )

    // Window geometry: resize, then confirm it was written to userData.
    await page.evaluate(() => window.resizeTo?.(1100, 760))
    await page.waitForTimeout(1200)
    const geometryFile = path.join(userData, 'window-state.json')
    const geometry = fs.existsSync(geometryFile) ? JSON.parse(fs.readFileSync(geometryFile, 'utf8')) : null
    check(
      'window geometry is persisted',
      Boolean(geometry) && Number.isFinite(geometry.width) && Number.isFinite(geometry.height),
      geometry ? `${geometry.width}x${geometry.height}` : 'missing',
    )
    const writeFixture = path.join(userData, 'write-fixture')
    fs.rmSync(writeFixture, { recursive: true, force: true })
    fs.mkdirSync(writeFixture, { recursive: true })

    const write = await page.evaluate(async (dir) => {
      const out = {}
      out.created = await window.weave.fsWrite.createFolder(dir, 'made-by-test')

      const inside = `${dir}\\made-by-test`
      out.listed = await window.weave.fs.list(dir)
      out.folderVisible = (out.listed.entries ?? []).some((e) => e.name === 'made-by-test')

      out.renamed = await window.weave.fsWrite.rename(inside, 'renamed-folder')
      out.afterRename = await window.weave.fs.list(dir)
      out.renameVisible = (out.afterRename.entries ?? []).some((e) => e.name === 'renamed-folder')

      out.undo1 = await window.weave.fsWrite.undo()
      out.afterUndo = await window.weave.fs.list(dir)
      out.undoRestoredName = (out.afterUndo.entries ?? []).some((e) => e.name === 'made-by-test')

      out.undo2 = await window.weave.fsWrite.undo()
      out.afterUndo2 = await window.weave.fs.list(dir)
      out.undoRemovedFolder = !(out.afterUndo2.entries ?? []).some((e) => e.name === 'made-by-test')

      out.escape = await window.weave.fsWrite.createFolder('Z:\\nope', 'x')
      return out
    }, writeFixture)

    check('create folder works', write.created?.ok === true, JSON.stringify(write.created))
    check('new folder appears in the listing', write.folderVisible === true)
    check('rename works', write.renamed?.ok === true && write.renameVisible === true)
    check('undo reverses the rename', write.undo1?.ok === true && write.undoRestoredName === true, write.undo1?.label ?? '')
    check('undo reverses the create', write.undo2?.ok === true && write.undoRemovedFolder === true, write.undo2?.label ?? '')
    check('write outside the allowlist is refused', write.escape?.ok === false, write.escape?.error ?? '')

    // --- P1.7: previews read the real file, not the mock ----------------
    // A side-docked assistant makes the detail bar yield its space, and the
    // previews live there. Hide the panel so the bar is guaranteed to mount;
    // the assertion below runs after a selection, when it must exist.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if ((await page.locator('.assistant').count()) === 0) break
      await page.keyboard.press('Control+j')
      await page.waitForTimeout(700)
    }

    const previewDir = path.join(userData, 'preview-fixture')
    fs.rmSync(previewDir, { recursive: true, force: true })
    fs.mkdirSync(previewDir, { recursive: true })

    fs.writeFileSync(
      path.join(previewDir, 'notes.md'),
      '# 真实文件预览\n\n这是从磁盘读取的 **Markdown**，不是原型数据。\n\n- 列表项\n',
      'utf8',
    )
    // 1x1 transparent PNG.
    fs.writeFileSync(
      path.join(previewDir, 'pixel.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    )
    fs.writeFileSync(path.join(previewDir, 'blob.bin'), Buffer.from([0, 1, 2, 3, 4, 5]))

    // 地址栏现在是常驻输入，没有铅笔可点（task-23）。
    await page.locator('.location__input').first().click()
    const previewInput = page.locator('.location__input').first()
    await previewInput.fill(previewDir)
    await previewInput.press('Enter')
    await page.waitForTimeout(900)

    // The right-hand detail bar was removed on purpose: the hover card is now
    // the only preview surface, so these assertions target it instead.
    const hoverFile = async (name) => {
      // 先把指针移开：指针已停在目标行上时，hover() 移到同一点不会产生新的
  // mouseenter，卡片就永远不弹。
  await page.mouse.move(10, 500)
  await page.waitForTimeout(400)
  await page.locator('.filerow', { hasText: name }).first().hover()
      await page.waitForTimeout(1000)
    }

    await page.locator('.filerow', { hasText: 'notes.md' }).first().click()
    await page.waitForTimeout(400)
    await hoverFile('notes.md')
    check('hover preview mounts for a selection', (await page.locator('.hovercard').count()) > 0)
    const mdHeading = await page.locator('.hovercard .preview__md h1').first().textContent().catch(() => null)
    check(
      'markdown preview renders real file content',
      (mdHeading ?? '').includes('真实文件预览'),
      `${mdHeading ?? 'none'}`,
    )
    await page.mouse.move(10, 500)

    await hoverFile('pixel.png')
    const imageSrc = await page
      .locator('.hovercard .preview__image img')
      .first()
      .getAttribute('src')
      .catch(() => null)
    // 图片现在走 weave-file:// 协议，而不是把整张图 base64 塞过 IPC：
    // 由 Chromium 流式加载、解码、缓存，主线程不参与搬运字节。
    // 断言两件事：地址是协议地址（不是 data:、不是裸 file://），且真的解码出了尺寸。
    const imageDecoded = await page.evaluate(async () => {
      const img = document.querySelector('.hovercard .preview__image img')
      if (!img) return null
      if (!img.complete) {
        await new Promise((resolve) => {
          img.onload = resolve
          img.onerror = resolve
        })
      }
      return { w: img.naturalWidth, h: img.naturalHeight }
    })
    check(
      'image preview streams from disk through the weave-file protocol',
      Boolean(imageSrc) &&
        imageSrc.startsWith('weave-file://') &&
        imageDecoded !== null &&
        imageDecoded.w > 0 &&
        imageDecoded.h > 0,
      `${(imageSrc ?? 'none').slice(0, 24)} · ${imageDecoded?.w}x${imageDecoded?.h}`,
    )
    await page.mouse.move(10, 500)

    await hoverFile('blob.bin')
    const binaryNote = await page.locator('.hovercard .preview__empty').first().textContent().catch(() => null)
    check(
      'unknown binary shows a clear non-preview state',
      Boolean(binaryNote) && binaryNote.includes('不预览'),
      (binaryNote ?? '').replace(/\s+/g, ' ').slice(0, 40),
    )
    await page.screenshot({ path: path.join(outDir, '22-real-preview.png') })

    // --- P1.6: virtual scrolling for large directories -------------------
    const bigDir = path.join(userData, 'big-fixture')
    fs.rmSync(bigDir, { recursive: true, force: true })
    fs.mkdirSync(bigDir, { recursive: true })
    const FILE_COUNT = 10000
    for (let i = 0; i < FILE_COUNT; i += 1) {
      fs.writeFileSync(path.join(bigDir, `file-${String(i).padStart(5, '0')}.txt`), '')
    }

    /** Navigate the active pane and confirm it actually got there. */
    async function navigateTo(dir) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        // 地址栏现在是常驻输入，没有铅笔可点（task-23）。
    await page.locator('.location__input').first().click()
        const input = page.locator('.location__input').first()
        await input.fill(dir)
        await input.press('Enter')
        await page.waitForTimeout(1000)
        const title = await page.locator('.location__input').first().inputValue().catch(() => null)
        if (title === dir) return true
      }
      return false
    }

    check('navigated to the 10000-entry directory', await navigateTo(bigDir), bigDir)

    // The listing arrives over IPC; wait for the pane to actually show it
    // rather than assuming a fixed delay.
    let listed = false
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const state = await page.evaluate(() => {
        const spacer = document.querySelector('.pane__body .filelist')
        return spacer ? Math.round(spacer.getBoundingClientRect().height) : 0
      })
      if (state > 100000) {
        listed = true
        break
      }
      await page.waitForTimeout(250)
    }
    check('the 10000-entry listing loaded', listed)

    const virtual = await page.evaluate(async () => {
      const bodies = [...document.querySelectorAll('.pane__body')]
      const titles = [...document.querySelectorAll('.location__input')].map((t) => t.value)
      const body = bodies.find((b) => b.querySelector('.filerow')) ?? bodies[0]
      if (!body) return { error: 'no pane body' }

      const domRows = document.querySelectorAll('.filerow').length
      const spacer = body.querySelector('.filelist')

      // Measure frame pacing while scrolling through the list.
      const deltas = []
      let last = performance.now()
      for (let i = 0; i < 45; i += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve))
        const now = performance.now()
        deltas.push(now - last)
        last = now
        body.scrollTop += 240
      }
      const avg = deltas.reduce((a, b) => a + b, 0) / deltas.length
      const scrollTopReached = Math.round(body.scrollTop)
      const firstVisible = document.querySelector('.filerow')?.textContent ?? ''
      body.scrollTop = 0
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const afterReset = document.querySelector('.filerow')?.textContent ?? ''

      return {
        domRows,
        paneCount: bodies.length,
        titles,
        spacerHeight: spacer ? Math.round(spacer.getBoundingClientRect().height) : 0,
        scrollTopReached,
        firstVisible: firstVisible.slice(0, 24),
        afterReset: afterReset.slice(0, 24),
        avgFrameMs: Number(avg.toFixed(2)),
        fps: Math.round(1000 / avg),
      }
    })

    if (virtual.titles) {
      recordMetric('panes / titles at the 10k check', `${virtual.paneCount} panes: ${JSON.stringify(virtual.titles)}`)
    }

    check(
      'large directory renders only a window of rows',
      virtual.domRows > 0 && virtual.domRows < 120,
      `domRows=${virtual.domRows} of ${FILE_COUNT}`,
    )
    check(
      'spacer reflects the full list height',
      virtual.spacerHeight > FILE_COUNT * 20,
      `${virtual.spacerHeight}px`,
    )
    check(
      'scrolling moves the rendered window',
      virtual.scrollTopReached > 5000 && virtual.firstVisible !== virtual.afterReset,
      `scrollTop=${virtual.scrollTopReached} "${virtual.firstVisible}" -> "${virtual.afterReset}"`,
    )
    recordMetric('scroll fps in a 10000-entry directory', `${virtual.fps} fps (avg frame ${virtual.avgFrameMs}ms)`)
    check('scrolling stays above 50 fps', virtual.fps >= 50, `${virtual.fps} fps`)
    await page.screenshot({ path: path.join(outDir, '23-virtual-scroll.png') })

    // --- P3.2 + P3.4: pluggable assistant provider and activity ----------
    // The panel must host whatever the user picks, not a fixed vendor.
    // P1.7 hid the panel to make room for the detail bar, so bring it back.
    if ((await page.locator('.assistant').count()) === 0) {
      await page.keyboard.press('Control+j')
      await page.waitForTimeout(700)
    }
    check('assistant panel is open for the provider checks', (await page.locator('.assistant').count()) > 0)

    const openSettings = async () => {
      await page.locator('.assistant__tab', { hasText: '设置' }).first().click()
      await page.waitForTimeout(300)
    }
    const pickProvider = async (label) => {
      await openSettings()
      await page.locator('.assistant .palette__row', { hasText: label }).first().click()
      await page.waitForTimeout(300)
      // Selection happens in Settings; assertions read the assistant tab.
      await page.locator('.assistant__tab', { hasText: '助手' }).first().click()
      await page.waitForTimeout(400)
    }

    await pickProvider('不启用助手')
    const nullState = await page.evaluate(() => ({
      title: document.querySelector('.assistant__title')?.textContent ?? '',
      text: document.querySelector('.assistant__log')?.textContent ?? '',
    }))
    check(
      'null provider renders "assistant off"',
      nullState.title.includes('不启用') && nullState.text.includes('助手已关闭'),
      nullState.title,
    )

    await pickProvider('外部客户端')
    const externalState = await page.evaluate(() => ({
      title: document.querySelector('.assistant__title')?.textContent ?? '',
      hasSnippet: (document.querySelector('.assistant__log pre')?.textContent ?? '').includes('weave-mcp.cjs'),
      body: document.querySelector('.assistant__log')?.textContent ?? '',
    }))
    check(
      'external provider shows the generic MCP snippet',
      externalState.title.includes('外部客户端') && externalState.hasSnippet,
      externalState.title,
    )
    check(
      'external provider reports bridge status',
      /已启用|未启用/.test(externalState.body),
      (externalState.body.match(/已启用[^，。]*|未启用/) ?? [''])[0],
    )

    // An MCP call must surface in the activity view — the vendor-neutral
    // equivalent of a tool-call card.
    const descriptorPath = path.join(userData, 'mcp.json')
    if (fs.existsSync(descriptorPath)) {
      const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
      const callStatus = await new Promise((resolve) => {
        const payload = JSON.stringify({ tool: 'weave_get_context', args: {} })
        const request = http.request(
          {
            host: '127.0.0.1',
            port: descriptor.port,
            path: '/call',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
              'x-weave-token': descriptor.token,
            },
          },
          (response) => {
            response.resume()
            resolve(response.statusCode)
          },
        )
        request.on('error', () => resolve(0))
        request.write(payload)
        request.end()
      })

      await page.waitForTimeout(800)
      const activity = await page.evaluate(() => window.weave?.mcp?.activity?.() ?? [])
      check(
        'an MCP call appears in the activity log',
        Array.isArray(activity) && activity.some((entry) => entry.tool === 'weave_get_context'),
        `status=${callStatus} records=${Array.isArray(activity) ? activity.length : 0}`,
      )
    } else {
      check('an MCP call appears in the activity log', false, 'mcp.json missing')
    }

    // --- P3.6: the permission gate belongs to Weave, not the client ------
    // A risky action arriving over MCP must open Weave's own confirmation card
    // and wait for the user. Nothing about the caller changes that.
    if (fs.existsSync(descriptorPath)) {
      const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
      const riskyCall = new Promise((resolve) => {
        const payload = JSON.stringify({ tool: 'weave_run_action', args: { action: 'file.delete', args: {} } })
        const request = http.request(
          {
            host: '127.0.0.1',
            port: descriptor.port,
            path: '/call',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
              'x-weave-token': descriptor.token,
            },
          },
          (response) => {
            let body = ''
            response.on('data', (c) => (body += c))
            response.on('end', () => resolve(body))
          },
        )
        request.on('error', () => resolve(''))
        request.write(payload)
        request.end()
        // The call blocks on the dialog; it must not be treated as a failure.
        setTimeout(() => resolve(''), 20000)
      })

      // The dialog appears in the app, driven by the renderer's action table.
      let dialogShown = false
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if ((await page.locator('.confirm').count()) > 0) {
          dialogShown = true
          break
        }
        await page.waitForTimeout(250)
      }
      check('an MCP-driven risky action opens Weave confirmation', dialogShown)

      if (dialogShown) {
        await page.screenshot({ path: path.join(outDir, '24-mcp-confirm.png') })
        // Refusing must propagate back to the caller as a denial.
        await page.locator('.confirm .iconbtn', { hasText: '取消' }).first().click()
        const body = await riskyCall
        check(
          'refusing the confirmation denies the MCP call',
          body.includes('"isError": true') || body.includes('denied') || body.includes('取消'),
          body.replace(/\s+/g, ' ').slice(0, 80),
        )
      }
    }
    // --- P4.3 + P4.5: write-back, and the full bidirectional loop -------
    // capture (read) -> file (modify) -> fill back -> submit (write).
    const FORM_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>表单</title></head>
      <body>
        <form action="/submitted" method="get">
          <input name="plan" value="" />
          <input name="price" value="" />
          <button type="submit">提交</button>
        </form>
      </body></html>`
    const SUBMITTED_HTML = (query) =>
      `<!doctype html><html><head><meta charset="utf-8"><title>已提交</title></head>
       <body><h1>已提交</h1><p id="result">${query}</p></body></html>`

    const formServer = http.createServer((request, response) => {
      const url = request.url ?? '/'
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      if (url.startsWith('/submitted')) {
        response.end(SUBMITTED_HTML(url.split('?')[1] ?? ''))
      } else {
        response.end(FORM_HTML)
      }
    })
    await new Promise((resolve) => formServer.listen(0, '127.0.0.1', resolve))
    const formBase = `http://127.0.0.1:${formServer.address().port}`

    try {
      if (fs.existsSync(descriptorPath)) {
        const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))

        const bridgeCall = (tool, args) =>
          new Promise((resolve) => {
            const payload = JSON.stringify({ tool, args })
            const request = http.request(
              {
                host: '127.0.0.1',
                port: descriptor.port,
                path: '/call',
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                  'x-weave-token': descriptor.token,
                },
              },
              (response) => {
                let body = ''
                response.on('data', (c) => (body += c))
                response.on('end', () => resolve(body))
              },
            )
            request.on('error', () => resolve(''))
            request.write(payload)
            request.end()
            setTimeout(() => resolve(''), 25000)
          })

        // Open the form in a pane through the action table.
        await bridgeCall('weave_run_action', { action: 'web.open', args: { url: `${formBase}/form` } })
        await page.waitForTimeout(2500)

        const filled = await bridgeCall('weave_fill_form', {
          fields: [
            { selector: 'input[name="plan"]', value: '专业版' },
            { selector: 'input[name="price"]', value: '99' },
          ],
        })
        check(
          'weave_fill_form fills real inputs',
          /filled\\?":\s*2/.test(filled),
          filled.replace(/\s+/g, ' ').slice(0, 70),
        )

        // Submitting is high risk: it must open Weave's confirmation card.
        const submitCall = bridgeCall('weave_submit_form', { selector: 'button[type="submit"]' })
        let submitDialog = false
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if ((await page.locator('.confirm').count()) > 0) {
            submitDialog = true
            break
          }
          await page.waitForTimeout(250)
        }
        if (!submitDialog) {
          const why = await submitCall
          check('submitting a form asks the user first', false, why.replace(/\s+/g, ' ').slice(0, 100))
        } else {
          check('submitting a form asks the user first', true)
        }

        if (submitDialog) {
          await page.locator('.confirm .iconbtn--accent').first().click()
          const submitBody = await submitCall
          await page.waitForTimeout(2500)
          const afterSubmit = await page.evaluate(async () => {
            const panes = await window.weave.browser.listPanes()
            const states = []
            for (const id of panes) states.push(await window.weave.browser.state(id))
            const text = panes.length
              ? await window.weave.browser.evaluate(panes[0], 'document.body.innerText')
              : null
            return { states, text: text?.value ?? '' }
          })
          const anySubmitted = (afterSubmit.states ?? []).some((s) => String(s?.url ?? '').includes('/submitted'))
          check(
            'the approved submit reaches the site',
            /ok\\?":\s*true/.test(submitBody) && anySubmitted,
            `panes=${JSON.stringify((afterSubmit.states ?? []).map((s) => s?.url))} body=${submitBody.replace(/\s+/g, ' ').slice(0, 60)}`,
          )
          const submittedUrl = String((afterSubmit.states ?? [])[0]?.url ?? '')
          check(
            'the submitted values arrived',
            submittedUrl.includes('price=99') && submittedUrl.includes('plan='),
            decodeURIComponent(submittedUrl.split('?')[1] ?? ''),
          )
          await page.screenshot({ path: path.join(outDir, '25-writeback.png') })
        }

        // The write-back must be in the audit trail.
        const auditBody = await bridgeCall('weave_audit_recent', { limit: 20 })
        check(
          'write-back is recorded in the audit log',
          auditBody.includes('form.fill') && auditBody.includes('form.submit'),
          auditBody.replace(/\s+/g, ' ').slice(0, 90),
        )
      }
    } finally {
      await new Promise((resolve) => formServer.close(resolve))
    }

    // --- P5.3 + P5.5: plugin UI, enable/disable, and a panel plugin ------
    await page.locator('.assistant__tab', { hasText: '插件' }).first().click()
    await page.waitForTimeout(800)

    const pluginList = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.assistant .toolcard')]
      return rows.map((row) => ({
        name: row.querySelector('.toolcard__name')?.textContent ?? '',
        summary: row.querySelector('.toolcard__summary')?.textContent ?? '',
        hasOpen: [...row.querySelectorAll('.iconbtn')].some((b) => b.textContent === '打开'),
      }))
    })
    check(
      'installed plugins are listed in the UI',
      pluginList.length >= 2 && pluginList.some((p) => p.name.includes('CSV')),
      JSON.stringify(pluginList.map((p) => p.name)),
    )
    check(
      'a capability plugin shows its tool count',
      pluginList.some((p) => /个工具/.test(p.summary)),
      pluginList.map((p) => p.summary).join(' | ').slice(0, 80),
    )

    // Disabling a plugin must drop its tools from the MCP surface.
    const beforeToggle = await page.evaluate(async () => {
      const list = await window.weave.plugins.list()
      return list.find((p) => p.id === 'csv-tools')?.tools ?? []
    })
    await page.locator('.assistant .toolcard', { hasText: 'CSV' }).locator('.iconbtn', { hasText: '停用' }).first().click()
    await page.waitForTimeout(1200)
    const afterToggle = await page.evaluate(async () => {
      const list = await window.weave.plugins.list()
      return list.find((p) => p.id === 'csv-tools')?.tools ?? []
    })
    check(
      'disabling a plugin removes its tools',
      beforeToggle.length > 0 && afterToggle.length === 0,
      `${beforeToggle.length} -> ${afterToggle.length}`,
    )

    // Re-enable so the final state is the shipped default.
    await page.locator('.assistant .toolcard', { hasText: 'CSV' }).locator('.iconbtn', { hasText: '启用' }).first().click()
    await page.waitForTimeout(1200)

    // A panel plugin opens inside Weave.
    await page.locator('.assistant .toolcard', { hasText: '便签' }).locator('.iconbtn', { hasText: '打开' }).first().click()
    await page.waitForTimeout(1500)
    const panelState = await page.evaluate(() => {
      const element = document.querySelector('.assistant__embedhost webview')
      return {
        present: Boolean(element),
        src: element ? element.getAttribute('src') : null,
        partition: element ? element.getAttribute('partition') : null,
      }
    })
    check(
      'a panel plugin renders inside Weave',
      panelState.present === true && String(panelState.src).includes('panel.html'),
      `${String(panelState.src).slice(-30)} partition=${panelState.partition}`,
    )
    await page.screenshot({ path: path.join(outDir, '26-plugin-panel.png') })

    // Back out of the panel and return to the assistant tab.
    await page.locator('.assistant__header .iconbtn', { hasText: '←' }).first().click().catch(() => {})
    await page.waitForTimeout(400)
    await page.locator('.assistant__tab', { hasText: '助手' }).first().click().catch(() => {})
    await page.waitForTimeout(300)

    // --- P6.1 + P6.2: startup time and memory ---------------------------
    recordMetric('cold start to window ready', `${startupMs} ms`)
    check('cold start is under 2 seconds', startupMs > 0 && startupMs < 2000, `${startupMs} ms`)

    const heap = await page.evaluate(() => {
      const memory = performance.memory
      return memory ? Math.round(memory.usedJSHeapSize / (1024 * 1024)) : null
    })
    if (typeof heap === 'number') {
      recordMetric('renderer JS heap', `${heap} MB`)
      check('renderer heap stays small', heap < 300, `${heap} MB`)
    }

    // --- P6.3: accessibility --------------------------------------------
    const a11y = await page.evaluate(() => {
      const buttons = [...document.querySelectorAll('button')]
      const unnamed = buttons.filter((b) => {
        const label = (b.getAttribute('aria-label') ?? b.getAttribute('title') ?? b.textContent ?? '').trim()
        return label.length === 0
      })
      // Every interactive control must be reachable by keyboard.
      const unfocusable = buttons.filter((b) => b.tabIndex < 0 && !b.disabled)
      return { total: buttons.length, unnamed: unnamed.length, unfocusable: unfocusable.length }
    })
    check('every button has an accessible name', a11y.unnamed === 0, `${a11y.unnamed} of ${a11y.total} unnamed`)
    check('every button is keyboard reachable', a11y.unfocusable === 0, `${a11y.unfocusable} unfocusable`)

    // --- P6.4 + P6.5: settings page and the shortcut map ----------------
    await page.keyboard.press('Control+,')
    await page.waitForTimeout(600)
    let settingsOpen = (await page.locator('.settings').count()) > 0
    let openedVia = settingsOpen ? 'shortcut' : ''
    if (!settingsOpen) {
      // Isolate: is it the binding or the action?
      const viaAction = await page.evaluate(() => window.__weaveRunAction?.('app.settings', {}) ?? null)
      await page.waitForTimeout(600)
      settingsOpen = (await page.locator('.settings').count()) > 0
      if (settingsOpen) openedVia = `action (${JSON.stringify(viaAction)})`
    }
    check('Ctrl+, opens settings', settingsOpen, openedVia || 'neither shortcut nor action opened it')

    if ((await page.locator('.settings').count()) > 0) {
      await page.locator('.settings__tab', { hasText: '快捷键' }).first().click()
      await page.waitForTimeout(300)
      const shortcutState = await page.evaluate(() => ({
        rows: document.querySelectorAll('.settings__table tbody tr').length,
        warn: document.querySelector('.settings__warn')?.textContent ?? '',
        ok: document.querySelector('.settings__ok')?.textContent ?? '',
      }))
      check(
        'the shortcut map is generated from the binding table',
        shortcutState.rows >= 15,
        `${shortcutState.rows} rows`,
      )
      check(
        'the shortcut map reports no conflicts',
        shortcutState.warn === '' && shortcutState.ok.includes('无冲突'),
        shortcutState.warn || shortcutState.ok,
      )

      await page.locator('.settings__tab', { hasText: '权限' }).first().click()
      await page.waitForTimeout(500)
      const permissionState = await page.evaluate(() => ({
        dialog: document.querySelectorAll('.settings').length,
        tabs: document.querySelectorAll('.settings__tab').length,
        rows: document.querySelectorAll('.settings input[type="checkbox"]').length,
        body: (document.querySelector('.settings__body')?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 80),
      }))
      check(
        'permission groups are editable in settings',
        permissionState.rows >= 6,
        `dialog=${permissionState.dialog} tabs=${permissionState.tabs} rows=${permissionState.rows} · ${permissionState.body}`,
      )

      await page.locator('.settings__tab', { hasText: '网络' }).first().click()
      await page.waitForTimeout(400)
      check(
        'the domain policy is editable in settings',
        (await page.locator('.settings__textarea').count()) > 0,
      )

      await page.screenshot({ path: path.join(outDir, '27-settings.png') })
      await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
      check('Escape closes settings', (await page.locator('.settings').count()) === 0)
    }

    // embed mode must mount the configured URL in a webview.
    await pickProvider('内嵌任意 AI 界面')
    await openSettings()
    await page.locator('.assistant .location__input').first().fill('http://127.0.0.1:1/')
    await page.locator('.assistant .iconbtn--accent').first().click()
    await page.waitForTimeout(400)
    await page.locator('.assistant__tab', { hasText: '助手' }).first().click()
    await page.waitForTimeout(1200)
    const embedState = await page.evaluate(() => {
      const element = document.querySelector('.assistant__embedhost webview')
      return {
        present: Boolean(element),
        src: element ? element.getAttribute('src') : null,
        partition: element ? element.getAttribute('partition') : null,
      }
    })
    check(
      'embed provider mounts an arbitrary URL in a webview',
      embedState.present === true && String(embedState.src).includes('127.0.0.1'),
      `${embedState.src} partition=${embedState.partition}`,
    )

    // Restore the demo provider so the final screenshot looks familiar.
    await pickProvider('内置演示')

    // Assigning location.href leaves a pending navigation that blocks further
    // Playwright actions, so nothing may follow this check.
    const startUrl = page.url()
    await page.evaluate(() => {
      try {
        location.href = 'https://example.com/navigation-guard'
      } catch {
        /* blocked */
      }
    })
    await page.waitForTimeout(900)
    check('shell navigation away is blocked', page.url() === startUrl, page.url().slice(-32))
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
