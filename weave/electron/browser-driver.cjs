// Browser driver: the main process's handle on the pages shown in web panes.
//
// Why this exists instead of a separate Playwright Chrome: P0.1 established
// that a webview guest is a full Chromium page that can be driven directly.
// Reusing it means the page the user watches IS the page the agent acts on —
// no second browser, no cookie syncing, no divergence.
//
// The renderer owns the pane → guest mapping (it knows which pane hosts which
// `<webview>`), so it registers the association here. Every primitive below
// resolves through that mapping and refuses unknown panes rather than guessing.

const { webContents } = require('electron')

/** paneId -> guest webContents id */
const paneToGuest = new Map()
/** guest webContents id -> the guest's webContents */
const guests = new Map()

/** Called from main when a webview attaches. */
function trackGuest(contents) {
  guests.set(contents.id, contents)
  contents.once('destroyed', () => {
    guests.delete(contents.id)
    for (const [paneId, guestId] of paneToGuest) {
      if (guestId === contents.id) paneToGuest.delete(paneId)
    }
  })
}

/** Renderer tells us which pane hosts which guest. */
function registerPane(paneId, guestId) {
  const id = Number(guestId)
  if (!Number.isFinite(id) || !guests.has(id)) {
    return { ok: false, error: `未知的 guest webContents：${guestId}` }
  }
  paneToGuest.set(String(paneId), id)
  return { ok: true }
}

function unregisterPane(paneId) {
  paneToGuest.delete(String(paneId))
  return { ok: true }
}

function guestFor(paneId) {
  const id = paneToGuest.get(String(paneId))
  if (id === undefined) return undefined
  const contents = guests.get(id)
  if (!contents || contents.isDestroyed()) return undefined
  return contents
}

/** Run an expression in the guest page and return its value. */
async function evaluate(paneId, expression) {
  const contents = guestFor(paneId)
  if (!contents) return { ok: false, error: '该窗格没有可驱动的网页' }
  if (typeof expression !== 'string' || !expression.trim()) {
    return { ok: false, error: '表达式为空' }
  }
  try {
    const value = await contents.executeJavaScript(expression, true)
    return { ok: true, value }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** Navigate the guest to a URL. */
async function navigate(paneId, url) {
  const contents = guestFor(paneId)
  if (!contents) return { ok: false, error: '该窗格没有可驱动的网页' }
  if (!/^https?:\/\//i.test(String(url ?? ''))) {
    return { ok: false, error: '只允许 http(s) 地址' }
  }
  try {
    // A superseded navigation rejects with ERR_ABORTED; that is expected.
    await contents.loadURL(url).catch(() => {})
    return { ok: true, url: contents.getURL() }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** Current URL and title of the guest. */
function state(paneId) {
  const contents = guestFor(paneId)
  if (!contents) return { ok: false, error: '该窗格没有可驱动的网页' }
  return { ok: true, url: contents.getURL(), title: contents.getTitle() }
}

/** Panes currently drivable. */
function listPanes() {
  return [...paneToGuest.keys()]
}

module.exports = { trackGuest, registerPane, unregisterPane, evaluate, navigate, state, listPanes }
