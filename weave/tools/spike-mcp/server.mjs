// Minimal MCP stdio server for the P0.3 spike.
//
// Proves that DSH's MCP client can connect to a server Weave provides, list its
// tools, and call them. Zero dependencies: the transport is newline-delimited
// JSON-RPC 2.0 over stdin/stdout, per the MCP stdio spec.
//
// The tools deliberately touch the real filesystem, so a successful call proves
// the whole path (DSH → MCP → Node → disk) rather than echoing a string.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'weave-spike', version: '0.1.0' }

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

const TOOLS = [
  {
    name: 'weave_ping',
    description: '健康检查。返回 pong、进程 PID 与当前工作目录。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'weave_list_dir',
    description: '列出一个目录的直接子项（名称、类型、大小）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '绝对路径，省略则为当前目录' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'weave_read_file',
    description: '读取一个 UTF-8 文本文件的前若干行。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '绝对路径' },
        limit: { type: 'number', description: '最多返回行数，默认 60' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_get_context',
    description: '返回 Weave 界面的当前上下文（原型实现：占位）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

async function callTool(name, args) {
  switch (name) {
    case 'weave_ping':
      return textResult(
        JSON.stringify({ pong: true, pid: process.pid, cwd: process.cwd(), server: SERVER_INFO }, null, 2),
      )

    case 'weave_list_dir': {
      const target = path.resolve(args?.path ?? process.cwd())
      const entries = fs.readdirSync(target, { withFileTypes: true })
      const rows = entries.slice(0, 200).map((entry) => {
        let size
        if (entry.isFile()) {
          try {
            size = fs.statSync(path.join(target, entry.name)).size
          } catch {
            size = undefined
          }
        }
        return {
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
          ...(size === undefined ? {} : { size }),
        }
      })
      return textResult(JSON.stringify({ path: target, count: rows.length, entries: rows }, null, 2))
    }

    case 'weave_read_file': {
      const target = path.resolve(String(args?.path ?? ''))
      const limit = Math.min(Number(args?.limit ?? 60) || 60, 500)
      const text = fs.readFileSync(target, 'utf8')
      const lines = text.split(/\r?\n/)
      const head = lines.slice(0, limit)
      return textResult(
        `path: ${target}\nlines: ${lines.length} (showing ${head.length})\n---\n` + head.join('\n'),
      )
    }

    case 'weave_get_context':
      return textResult(
        JSON.stringify(
          {
            note: '原型占位：真实实现会返回窗格布局、当前目录、选中项与打开的网站。',
            activePane: { kind: 'files', path: 'D:/work/ai-native-f' },
            openTabs: 1,
          },
          null,
          2,
        ),
      )

    default:
      return errorResult(`未知工具：${name}`)
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return

  let request
  try {
    request = JSON.parse(trimmed)
  } catch {
    return // malformed input: the spec says ignore unparseable frames
  }

  const { id, method, params } = request

  // Notifications carry no id and get no response.
  const isNotification = id === undefined || id === null
  if (isNotification) {
    if (method === 'notifications/initialized') {
      process.stderr.write('[weave-spike] client initialized\n')
    }
    return
  }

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

      case 'tools/list':
        reply(id, { tools: TOOLS })
        break

      case 'tools/call': {
        const name = params?.name
        const args = params?.arguments ?? {}
        if (!TOOLS.some((tool) => tool.name === name)) {
          reply(id, errorResult(`未知工具：${name}`))
          break
        }
        reply(id, await callTool(name, args))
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
  process.stderr.write('[weave-spike] stdin closed, exiting\n')
  process.exit(0)
})

process.stderr.write(`[weave-spike] ready (pid ${process.pid})\n`)
