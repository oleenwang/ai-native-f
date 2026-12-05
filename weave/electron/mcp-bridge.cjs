// Loopback bridge between the running Weave app and MCP forwarder processes.
//
// The app holds the state (panes, allowlists, the shared action table), so the
// MCP server cannot be a separate authority — it must ask the app. This exposes
// exactly one verb on 127.0.0.1 with a per-run random token:
//
//   POST /call  { tool, args }  ->  { content, isError? }
//
// Rules:
//   - binds to 127.0.0.1 only, never a routable interface
//   - a random token is required; it is written to mcp.json for the forwarder
//   - the descriptor file is removed on shutdown so a stale token cannot be used

const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const DESCRIPTOR = 'mcp.json'

/**
 * Start the bridge.
 *
 * @param {{ userDataPath: string, dispatch: (tool: string, args: object) => Promise<object> }} options
 * @returns {Promise<{ port: number, token: string, stop: () => Promise<void>, descriptorPath: string }>}
 */
async function start({ userDataPath, dispatch }) {
  const token = crypto.randomBytes(24).toString('hex')
  const descriptorPath = path.join(userDataPath, DESCRIPTOR)

  const server = http.createServer((request, response) => {
    if (request.method !== 'POST' || !(request.url ?? '').startsWith('/call')) {
      response.writeHead(404).end('not found')
      return
    }
    if (request.headers['x-weave-token'] !== token) {
      response.writeHead(401).end('unauthorized')
      return
    }

    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      body += chunk
      // Refuse runaway payloads rather than buffering without bound.
      if (body.length > 8 * 1024 * 1024) request.destroy()
    })
    request.on('end', async () => {
      let payload
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        response.writeHead(400).end('bad json')
        return
      }
      try {
        const result = await dispatch(String(payload.tool ?? ''), payload.args ?? {})
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(result))
      } catch (error) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ content: [{ type: 'text', text: String(error.message) }], isError: true }))
      }
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port

  // The forwarder needs to find us: port + token + the app's pid for liveness.
  fs.mkdirSync(userDataPath, { recursive: true })
  fs.writeFileSync(descriptorPath, JSON.stringify({ port, token, pid: process.pid }, null, 2))

  return {
    port,
    token,
    descriptorPath,
    stop: async () => {
      try {
        fs.rmSync(descriptorPath, { force: true })
      } catch {
        /* already gone */
      }
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

module.exports = { start, DESCRIPTOR }
