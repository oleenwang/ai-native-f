// Domain policy for the browser driver.
//
// Every navigation the driver performs passes through here, so the rules live in
// one place instead of being re-checked at each call site.
//
// Three independent gates:
//   1. scheme      only http(s)
//   2. allow/deny  an explicit deny wins; a non-empty allow list is exclusive
//   3. rate        per-domain sliding window, so a loop cannot hammer a site
//
// The defaults are permissive for loopback (the app's own fixtures) and bounded
// for the public web. A product build would surface these as settings; the shape
// here is already what a settings page would edit.

/** Requests allowed per domain inside the window. */
const DEFAULT_LIMIT = { max: 30, windowMs: 60_000 }

const state = {
  allow: new Set(),
  deny: new Set(),
  limit: { ...DEFAULT_LIMIT },
  /** domain -> timestamps of recent navigations */
  hits: new Map(),
}

/** Loopback and the app's own origins are always permitted. */
function isLoopback(hostname) {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname.endsWith('.localhost')
  )
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** Replace the policy. Called from IPC (tests and, later, a settings page). */
function configure({ allow, deny, limit } = {}) {
  if (Array.isArray(allow)) {
    state.allow = new Set(allow.map((d) => String(d).toLowerCase()))
  }
  if (Array.isArray(deny)) {
    state.deny = new Set(deny.map((d) => String(d).toLowerCase()))
  }
  if (limit && Number.isFinite(limit.max) && Number.isFinite(limit.windowMs)) {
    state.limit = { max: Math.max(1, limit.max), windowMs: Math.max(1000, limit.windowMs) }
  }
  state.hits.clear()
  return snapshot()
}

function snapshot() {
  return {
    allow: [...state.allow],
    deny: [...state.deny],
    limit: { ...state.limit },
  }
}

/** Record one navigation against the domain's window. */
function record(hostname) {
  const now = Date.now()
  const cutoff = now - state.limit.windowMs
  const recent = (state.hits.get(hostname) ?? []).filter((t) => t > cutoff)
  recent.push(now)
  state.hits.set(hostname, recent)
  return recent.length
}

/**
 * Decide whether a navigation is allowed.
 *
 * @returns {{ ok: true, host: string } | { ok: false, code: string, error: string, host?: string }}
 */
function check(url) {
  const text = String(url ?? '')
  if (!/^https?:\/\//i.test(text)) {
    return { ok: false, code: 'bad-scheme', error: '只允许 http(s) 地址' }
  }

  const host = hostOf(text)
  if (!host) return { ok: false, code: 'bad-url', error: '无法解析的地址' }

  // Loopback is always allowed: it is the app's own fixtures and local dev.
  if (isLoopback(host)) return { ok: true, host }

  if (state.deny.has(host)) {
    return { ok: false, code: 'denied', host, error: `${host} 在拒绝列表中` }
  }
  if (state.allow.size > 0 && !state.allow.has(host)) {
    return { ok: false, code: 'not-allowed', host, error: `${host} 不在允许列表中` }
  }

  const count = record(host)
  if (count > state.limit.max) {
    return {
      ok: false,
      code: 'rate-limited',
      host,
      error: `${host} 触发速率限制（${state.limit.windowMs / 1000} 秒内最多 ${state.limit.max} 次）`,
    }
  }

  return { ok: true, host }
}

module.exports = { check, configure, snapshot, DEFAULT_LIMIT }
