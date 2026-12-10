// P3.1 acceptance: a real MCP client drives Weave through the stdio server.
//
// Chain under test:
//   this client -> weave-mcp.cjs (stdio) -> loopback bridge -> the running app
//
// Nothing here knows about DSH or any other assistant: the point is that any
// MCP client reaches the same tools.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeDirWithRetry } from './test-utils.mjs'
import { userDataPath } from './suite-env.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const mcpEntry = path.join(weaveRoot, 'weave-mcp.cjs')
const userData = userDataPath(here, '.mcp-userdata')
const outDir = path.join(weaveRoot, 'shots')

fs.mkdirSync(outDir, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

/** Launch the app and wait for its MCP bridge to announce itself. */
function startApp() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_NO_ATTACH_CONSOLE

    const child = spawn(electronExe, [mainEntry], { cwd: weaveRoot, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        reject(new Error('app did not report MCP readiness'))
      }
    }, 45000)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (/WEAVE_MCP_READY/.test(chunk) && !settled) {
        settled = true
        clearTimeout(timer)
        resolve(child)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => {
      const text = d.toString()
      if (/Error|error/.test(text) && !/cache/i.test(text)) process.stderr.write(`  [app] ${text}`)
    })
  })
}

/** Minimal MCP client over stdio. */
function startMcpClient() {
  const child = spawn(process.execPath, [mcpEntry], {
    cwd: weaveRoot,
    env: { ...process.env, WEAVE_USERDATA: userData },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const pending = new Map()
  let nextId = 1
  let buffer = ''

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => process.stderr.write(`  [mcp] ${d}`))

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`timeout waiting for ${method}`))
        }
      }, 20000)
    })

  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  return { child, request, notify }
}

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)
  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  // Install the example plugins the way a user would: copy folders into the
  // app's plugin directory. Nothing about them is special-cased.
  const pluginsDir = path.join(userData, 'plugins')
  fs.mkdirSync(pluginsDir, { recursive: true })
  const examplesDir = path.join(weaveRoot, 'examples', 'plugins')
  for (const name of fs.readdirSync(examplesDir)) {
    const from = path.join(examplesDir, name)
    if (!fs.statSync(from).isDirectory()) continue
    fs.cpSync(from, path.join(pluginsDir, name), { recursive: true })
  }

  console.log('launching Weave…')
  const app = await startApp()
  const descriptorPath = path.join(userData, 'mcp.json')
  check('app publishes an MCP descriptor', fs.existsSync(descriptorPath), descriptorPath)

  const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
  check(
    'descriptor carries a loopback port and a token',
    Number.isFinite(descriptor.port) && typeof descriptor.token === 'string' && descriptor.token.length >= 32,
    `port=${descriptor.port}`,
  )

  // The bridge must reject an unauthenticated caller.
  const unauthorised = await new Promise((resolve) => {
    const payload = JSON.stringify({ tool: 'weave_get_context', args: {} })
    const request = http.request(
      { host: '127.0.0.1', port: descriptor.port, path: '/call', method: 'POST', headers: { 'content-type': 'application/json' } },
      (response) => {
        response.resume()
        resolve(response.statusCode)
      },
    )
    request.on('error', () => resolve(0))
    request.write(payload)
    request.end()
  })
  check('bridge rejects calls without the token', unauthorised === 401, `status=${unauthorised}`)

  const client = startMcpClient()
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'weave-mcp-selftest', version: '0.1.0' },
    })
    check('MCP initialize succeeds', Boolean(init.protocolVersion), init.protocolVersion)
    check('server advertises tools', Boolean(init.capabilities?.tools))
    client.notify('notifications/initialized', {})

    const list = await client.request('tools/list', {})
    const names = (list.tools ?? []).map((t) => t.name)
    const builtins = names.filter((n) => !n.startsWith('weave_plugin_'))
    check('tools/list returns the Weave surface', builtins.length >= 8, builtins.join(', '))
    check(
      'the surface is vendor-neutral (no DSH-specific names)',
      builtins.every((n) => n.startsWith('weave_')),
      builtins.filter((n) => !n.startsWith('weave_')).join(',') || 'all prefixed',
    )

    // --- P5.1 + P5.2: a plugin contributes capability through MCP --------
    const pluginTool = names.find((n) => n.includes('csv_tools') || n.includes('csv-tools'))
    check(
      'an installed plugin contributes a namespaced tool',
      Boolean(pluginTool),
      pluginTool ?? `tools: ${names.filter((n) => n.startsWith('weave_plugin_')).join(',') || 'none'}`,
    )

    if (pluginTool) {
      const csvPath = path.join(userData, 'plugin-input.csv')
      fs.writeFileSync(csvPath, 'name,price\nbasic,29\nstandard,59\npro,99\n', 'utf8')
      const called = await client.request('tools/call', {
        name: pluginTool,
        arguments: { path: csvPath },
      })
      const calledText = called.content?.[0]?.text ?? ''
      check(
        'the plugin tool actually runs',
        calledText.includes('"rowCount": 3') && calledText.includes('"sum": 187'),
        calledText.replace(/\s+/g, ' ').slice(0, 90),
      )
      fs.rmSync(csvPath, { force: true })
    }

    // File domain: read the real directory this repo lives in.
    const listing = await client.request('tools/call', {
      name: 'weave_list_dir',
      arguments: { path: path.resolve(weaveRoot, '..') },
    })
    const listingText = listing.content?.[0]?.text ?? ''
    check('weave_list_dir reads a real directory', listingText.includes('"count"'), listingText.slice(0, 60).replace(/\n/g, ' '))

    const context = await client.request('tools/call', { name: 'weave_get_context', arguments: {} })
    const contextText = context.content?.[0]?.text ?? ''
    check('weave_get_context returns UI state', contextText.includes('tabs'), contextText.slice(0, 80).replace(/\n/g, ' '))

    // Action table: the AI path must equal the user path.
    const action = await client.request('tools/call', {
      name: 'weave_run_action',
      arguments: { action: 'pane.split', args: {} },
    })
    const actionText = action.content?.[0]?.text ?? ''
    check('weave_run_action runs through the shared action table', actionText.includes('"ok": true'), actionText.slice(0, 60))

    // Browser domain: needs a web pane, so open one first through the action table.
    await client.request('tools/call', {
      name: 'weave_run_action',
      arguments: { action: 'web.open', args: { url: 'https://example.com/' } },
    })

    /* 等页面真的加载完，而不是死等 3 秒。
     *
     * 死等的问题是**负载高时不够、负载低时浪费**：整机忙的时候 3 秒可能只拿到
     * 标题（快照 100 多字符），断言就红了 —— 但页面其实没问题。
     * 这里改成轮询到内容真的到位为止。 */
    let snapshotText = ''
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const probe = await client.request('tools/call', { name: 'weave_browser_snapshot', arguments: {} })
      snapshotText = probe.content?.[0]?.text ?? ''
      if (snapshotText.includes('example.com') && snapshotText.length > 100) break
    }

    const snapshot = { content: [{ type: 'text', text: snapshotText }] }
    check(
      'weave_browser_snapshot reads the visible page',
      snapshotText.includes('example.com') && snapshotText.length > 100,
      `${snapshotText.length} chars`,
    )

    // --- P3.5: hand a produced file back to the user --------------------
    const produced = path.join(userData, 'produced-by-ai.csv')
    fs.writeFileSync(produced, 'name,price\nbasic,29\n', 'utf8')

    const reveal = await client.request('tools/call', {
      name: 'weave_reveal',
      arguments: { path: produced },
    })
    const revealText = reveal.content?.[0]?.text ?? ''
    check(
      'weave_reveal accepts a produced file',
      revealText.includes('"ok": true'),
      revealText.replace(/\s+/g, ' ').slice(0, 70),
    )

    // --- P3.6: the permission gate is Weave's, not the client's ---------
    // The gate's blocking behaviour (an in-app confirmation card) is verified in
    // verify-electron.mjs, which can drive the UI. Here we only check that the
    // policy is discoverable, so a client can know what it may do unasked.
    const policy = await client.request('tools/call', { name: 'weave_policy', arguments: {} })
    const policyText = policy.content?.[0]?.text ?? ''
    check(
      'weave_policy reports what is allowed without asking',
      policyText.includes('readOnlyTools') && policyText.includes('domainPolicy'),
      policyText.length + ' chars',
    )

    // --- P4.1 + P4.2: a replayable capture pipeline ---------------------
    const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><title>套餐</title></head>
      <body><table>
        <thead><tr><th>名称</th><th>价格</th></tr></thead>
        <tbody>
          <tr><td>基础版</td><td>29</td></tr>
          <tr><td>标准版</td><td>59</td></tr>
          <tr><td>专业版</td><td>99</td></tr>
        </tbody>
      </table>
      <div class="card"><span class="title">A</span><span class="price">1</span></div>
      <div class="card"><span class="title">B</span><span class="price">2</span></div>
      </body></html>`

    const fixtureServer = http.createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(FIXTURE)
    })
    await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve))
    const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/plans`

    try {
      // A rule is a file, not code — that is what makes it diffable and replayable.
      const saved = await client.request('tools/call', {
        name: 'weave_rules_save',
        arguments: {
          rule: {
            id: 'plans-selftest',
            name: '套餐自测',
            url: fixtureUrl,
            extract: { kind: 'table' },
            output: { format: 'csv', name: 'plans-selftest' },
          },
        },
      })
      const savedText = saved.content?.[0]?.text ?? ''
      check('a rule can be saved as a file', savedText.includes('"ok": true') && savedText.includes('.json'), savedText.replace(/\s+/g, ' ').slice(0, 80))

      const listed = await client.request('tools/call', { name: 'weave_rules_list', arguments: {} })
      const listedText = listed.content?.[0]?.text ?? ''
      check('the rule shows up in the list', listedText.includes('plans-selftest'))

      const run1 = await client.request('tools/call', {
        name: 'weave_rules_run',
        arguments: { id: 'plans-selftest', settleMs: 800 },
      })
      const run1Text = run1.content?.[0]?.text ?? ''
      let run1Json = null
      try {
        run1Json = JSON.parse(run1Text)
      } catch {
        /* handled below */
      }
      check(
        'running the rule captures and saves rows',
        run1Json?.ok === true && run1Json.rowCount === 3 && typeof run1Json.path === 'string',
        `rows=${run1Json?.rowCount} path=${run1Json?.path} raw=${run1Text.replace(/\s+/g, ' ').slice(0, 120)}`,
      )

      if (run1Json?.path && fs.existsSync(run1Json.path)) {
        const csv = fs.readFileSync(run1Json.path, 'utf8')
        check(
          'the captured CSV has the expected content',
          csv.includes('名称') && csv.includes('基础版') && csv.split('\n').length >= 4,
          `${csv.split('\n').length} lines`,
        )
        fs.rmSync(run1Json.path, { force: true })
      }

      // Replay: the same rule, run again, must produce the same shape.
      const run2 = await client.request('tools/call', {
        name: 'weave_rules_run',
        arguments: { id: 'plans-selftest', settleMs: 800 },
      })
      let run2Json = null
      try {
        run2Json = JSON.parse(run2.content?.[0]?.text ?? '')
      } catch {
        /* handled below */
      }
      check(
        'the rule replays without changes',
        run2Json?.ok === true && run2Json.rowCount === run1Json?.rowCount,
        `rows=${run2Json?.rowCount}`,
      )
      if (run2Json?.path) fs.rmSync(run2Json.path, { force: true })

      // --- P4.4: the run is in the audit trail --------------------------
      const auditCall = await client.request('tools/call', {
        name: 'weave_audit_recent',
        arguments: { limit: 20 },
      })
      const auditText = auditCall.content?.[0]?.text ?? ''
      check(
        'captures are recorded in the audit log',
        auditText.includes('capture.run') && auditText.includes('rules.save'),
        auditText.replace(/\s+/g, ' ').slice(0, 90),
      )
    } finally {
      await new Promise((resolve) => fixtureServer.close(resolve))
    }
  } finally {
    client.child.stdin.end()
    await new Promise((resolve) => setTimeout(resolve, 400))
    client.child.kill()
    app.kill()
    await new Promise((resolve) => setTimeout(resolve, 1200))
  }

  const passed = results.filter((r) => r.ok).length
  const failed = results.filter((r) => !r.ok)
  if (failed.length) {
    console.error('\nfailed checks:')
    for (const item of failed) console.error(`  - ${item.name}: ${item.detail}`)
  }
  console.log(`\n${passed}/${results.length} MCP checks passed`)
  fs.writeFileSync(path.join(outDir, 'mcp-report.json'), JSON.stringify({ results, at: new Date().toISOString() }, null, 2))
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('P3.1 FAILED: ' + error.message)
  process.exit(1)
})
