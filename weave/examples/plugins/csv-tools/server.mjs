// Example capability plugin: CSV summarising.
//
// Demonstrates the plugin contract: a stdio MCP server in its own folder with a
// plugin.json beside it. Weave spawns this process and re-exports its tools, so
// any AI client connected to Weave can call them — the plugin never touches
// Weave's process.
//
// The tool is deliberately something Weave does not do itself: summarise a CSV
// without loading it into the UI.

import fs from 'node:fs'
import readline from 'node:readline'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'weave-plugin-csv', version: '1.0.0' }

const TOOLS = [
  {
    name: 'summarise_csv',
    description: '读取一个 CSV 文件，返回行数、列名与每列的数值汇总。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'CSV 文件的绝对路径' },
        maxRows: { type: 'number', description: '最多读取行数，默认 5000' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
]

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function splitLine(line) {
  const cells = []
  let current = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else if (ch === '"') {
        quoted = false
      } else {
        current += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      cells.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current)
  return cells
}

function summarise(filePath, maxRows) {
  if (!fs.existsSync(filePath)) return { ok: false, error: '文件不存在' }
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (!lines.length) return { ok: false, error: '文件为空' }

  const headers = splitLine(lines[0])
  const rows = lines.slice(1, Math.min(lines.length, maxRows + 1)).map(splitLine)

  const columns = headers.map((header, index) => {
    const values = rows.map((row) => row[index]).filter((v) => v !== undefined && v !== '')
    const numeric = values.map((v) => Number(v)).filter((n) => Number.isFinite(n))
    const isNumeric = numeric.length > 0 && numeric.length >= values.length * 0.8
    const entry = { name: header, filled: values.length }
    if (isNumeric) {
      const sum = numeric.reduce((a, b) => a + b, 0)
      entry.type = 'number'
      entry.sum = Number(sum.toFixed(4))
      entry.min = Math.min(...numeric)
      entry.max = Math.max(...numeric)
      entry.avg = Number((sum / numeric.length).toFixed(4))
    } else {
      entry.type = 'text'
      entry.unique = new Set(values).size
    }
    return entry
  })

  return { ok: true, file: filePath, rowCount: rows.length, columnCount: headers.length, columns }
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
  if (id === undefined || id === null) return

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      })
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    } else if (method === 'tools/call') {
      const name = params?.name
      if (name !== 'summarise_csv') {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true } })
        return
      }
      const args = params?.arguments ?? {}
      const result = summarise(String(args.path ?? ''), Number(args.maxRows ?? 5000))
      send({
        jsonrpc: '2.0',
        id,
        result: result.ok ? text(result) : { content: [{ type: 'text', text: result.error }], isError: true },
      })
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
  } catch (error) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } })
  }
})

rl.on('close', () => process.exit(0))
