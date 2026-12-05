#!/usr/bin/env node
// Weave MCP server — a thin stdio forwarder.
//
// Any MCP client can spawn this: Claude Desktop, Qoder, Cursor, WorkBuddy, DSH,
// or a homegrown agent. It speaks the MCP stdio protocol and forwards tool calls
// to the running Weave app over a loopback endpoint.
//
// Why a forwarder rather than the real thing: the app owns the state (panes,
// allowlists, action table). A separate process cannot act on it directly, and
// duplicating that state would drift.
//
// Client configuration looks like:
//
//   {
//     "mcpServers": {
//       "weave": {
//         "command": "node",
//         "args": ["D:/work/ai-native-f/weave/weave-mcp.cjs"]
//       }
//     }
//   }

const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'weave', version: '0.1.0' }

/** Candidate locations for the app's descriptor. */
function descriptorPaths() {
  const candidates = []
  if (process.env.WEAVE_USERDATA) candidates.push(path.join(process.env.WEAVE_USERDATA, 'mcp.json'))
  // Electron's default userData folder for this app name.
  candidates.push(path.join(os.homedir(), 'AppData', 'Roaming', 'Weave', 'mcp.json'))
  candidates.push(path.join(os.homedir(), 'Library', 'Application Support', 'Weave', 'mcp.json'))
  candidates.push(path.join(os.homedir(), '.config', 'Weave', 'mcp.json'))
  return candidates
}

function readDescriptor() {
  for (const candidate of descriptorPaths()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'))
      if (parsed && parsed.port && parsed.token) return { ...parsed, path: candidate }
    } catch {
      /* try the next candidate */
    }
  }
  return null
}

function callBridge(descriptor, tool, args) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ tool, args })
    const request = http.request(
      {
        host: '127.0.0.1',
        port: descriptor.port,
        path: '/call',
        method: 'POST',
        timeout: 30_000,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-weave-token': descriptor.token,
        },
      },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          body += chunk
        })
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`Weave 返回 ${response.statusCode}：${body.slice(0, 200)}`))
            return
          }
          try {
            resolve(JSON.parse(body))
          } catch (error) {
            reject(error)
          }
        })
      },
    )
    request.on('error', reject)
    request.on('timeout', () => {
      request.destroy()
      reject(new Error('Weave 没有响应（超时）'))
    })
    request.write(payload)
    request.end()
  })
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function toolList(descriptor) {
  // Tools come from the app so there is exactly one definition of the surface.
  return callBridge(descriptor, '__list_tools__', {}).then((result) => {
    if (result && Array.isArray(result.tools)) return result.tools
    return []
  })
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return

  let request
  try {
    request = JSON.parse(trimmed)
  } catch {
    return
  }

  const { id, method, params } = request
  if (id === undefined || id === null) {
    // Notifications need no response.
    if (method === 'notifications/initialized') {
      process.stderr.write('[weave-mcp] client initialized\n')
    }
    return
  }

  const descriptor = readDescriptor()

  try {
    switch (method) {
      case 'initialize':
        reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        })
        break

      case 'ping':
        reply(id, {})
        break

      case 'tools/list': {
        if (!descriptor) {
          reply(id, { tools: [] })
          break
        }
        const tools = await toolList(descriptor)
        reply(id, { tools })
        break
      }

      case 'tools/call': {
        if (!descriptor) {
          reply(id, {
            content: [{ type: 'text', text: 'Weave 没有运行，或 MCP 桥接未启用。请先启动 Weave。' }],
            isError: true,
          })
          break
        }
        const result = await callBridge(descriptor, String(params?.name ?? ''), params?.arguments ?? {})
        reply(id, result)
        break
      }

      case 'resources/list':
        reply(id, { resources: [] })
        break

      case 'prompts/list':
        reply(id, { prompts: [] })
        break

      default:
        fail(id, -32601, `Method not found: ${method}`)
    }
  } catch (error) {
    fail(id, -32603, `Internal error: ${error.message}`)
  }
})

rl.on('close', () => {
  process.stderr.write('[weave-mcp] stdin closed, exiting\n')
  process.exit(0)
})

process.stderr.write(`[weave-mcp] ready (pid ${process.pid})\n`)
