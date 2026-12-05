// Reusable static file server for the built prototype.
//
// Uses only node: builtins so it works without spawning anything. Both
// `serve.mjs` (interactive) and `check.mjs` (CI) share it.

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
}

/**
 * Start serving `dist/` on a loopback port.
 * @param {{ port?: number, root?: string }} options
 * @returns {Promise<{ url: string, port: number, close: () => Promise<void> }>}
 */
export function startServer({ port = 5184, root = path.join(projectRoot, 'dist') } = {}) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0])
    const candidate = path.join(root, urlPath === '/' ? 'index.html' : urlPath)
    const resolved = path.resolve(candidate)

    // Serve only inside root.
    if (!resolved.startsWith(root + path.sep)) {
      res.writeHead(403).end('forbidden')
      return
    }

    const filePath =
      fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()
        ? resolved
        : path.join(root, 'index.html')

    if (!fs.existsSync(filePath)) {
      res.writeHead(404).end('not built')
      return
    }

    res.writeHead(200, { 'content-type': MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream' })
    fs.createReadStream(filePath).pipe(res)
  })

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port
      resolvePromise({
        url: `http://127.0.0.1:${actual}/`,
        port: actual,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

export { projectRoot }
