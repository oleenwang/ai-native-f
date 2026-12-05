// Probe whether DSH exposes an MCP server endpoint.
// Its web GUI runs at http://127.0.0.1:56858 (per session context).
const bases = ['http://127.0.0.1:56858']
const paths = ['/', '/api', '/mcp', '/api/mcp', '/sse', '/messages']
for (const base of bases) {
  for (const p of paths) {
    try {
      const ctl = new AbortController()
      const t = setTimeout(() => ctl.abort(), 4000)
      const r = await fetch(base + p, { signal: ctl.signal, headers: { accept: 'application/json, text/event-stream, text/html' } })
      clearTimeout(t)
      const ct = r.headers.get('content-type') || ''
      const body = await r.text()
      console.log(`${String(r.status).padEnd(4)} ${p.padEnd(12)} ct=${ct.slice(0,40).padEnd(40)} len=${body.length}  ${body.slice(0,60).replace(/\s+/g,' ')}`)
    } catch (e) {
      console.log(`ERR  ${p.padEnd(12)} ${e.name}: ${e.message}`)
    }
  }
}
