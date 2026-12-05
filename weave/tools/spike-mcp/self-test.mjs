// Standalone MCP client to validate the spike server before wiring it into DSH.
//
// Speaks the same newline-delimited JSON-RPC the server expects, so a pass here
// isolates protocol bugs from DSH integration bugs.

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const serverPath = path.join(here, 'server.mjs')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function startServer() {
  const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] })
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
  child.stderr.on('data', (d) => process.stderr.write(`  [server] ${d}`))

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
      }, 8000)
    })

  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  return { child, request, notify }
}

async function main() {
  const { child, request, notify } = startServer()

  try {
    const init = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'weave-spike-client', version: '0.1.0' },
    })
    check('initialize returns a protocol version', Boolean(init.protocolVersion), init.protocolVersion)
    check('server advertises tools capability', Boolean(init.capabilities?.tools))
    check('server reports its identity', init.serverInfo?.name === 'weave-spike', init.serverInfo?.name)

    notify('notifications/initialized', {})

    const list = await request('tools/list', {})
    const names = (list.tools ?? []).map((t) => t.name)
    check('tools/list returns the four tools', names.length === 4, names.join(', '))
    check(
      'every tool has an input schema',
      (list.tools ?? []).every((t) => t.inputSchema && t.inputSchema.type === 'object'),
    )

    const ping = await request('tools/call', { name: 'weave_ping', arguments: {} })
    const pingText = ping.content?.[0]?.text ?? ''
    check('weave_ping returns pong', pingText.includes('"pong": true'))

    const listing = await request('tools/call', {
      name: 'weave_list_dir',
      arguments: { path: path.resolve(here, '..', '..') },
    })
    const listingText = listing.content?.[0]?.text ?? ''
    check('weave_list_dir reads a real directory', listingText.includes('"count"'), listingText.slice(0, 60))

    const read = await request('tools/call', {
      name: 'weave_read_file',
      arguments: { path: path.join(path.resolve(here, '..', '..'), 'package.json'), limit: 5 },
    })
    const readText = read.content?.[0]?.text ?? ''
    check('weave_read_file reads a real file', readText.includes('"name"'), readText.slice(0, 40).replace(/\n/g, ' '))

    const bad = await request('tools/call', { name: 'nope', arguments: {} })
    check('unknown tool returns isError', bad.isError === true)
  } finally {
    child.stdin.end()
    await new Promise((r) => setTimeout(r, 300))
    child.kill()
  }

  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} protocol checks passed`)
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('SPIKE FAILED: ' + error.message)
  process.exit(1)
})
