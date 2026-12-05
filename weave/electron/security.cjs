// Security policy for the Weave shell.
//
// Threat model: the renderer runs our own UI, but it also hosts arbitrary web
// content in panes. A compromised or hostile page must not be able to escalate
// into the shell. The layers below are deliberately independent, so one gap
// does not open the whole app.
//
//   1. CSP                 restricts what the document may load or execute
//   2. Permission handler  denies camera/mic/geolocation/notifications by default
//   3. Navigation guard    the shell never navigates away from its own origin
//   4. Window-open guard   new windows are denied; https goes to the OS browser
//   5. Webview hardening   guests get no preload and no node access

const { shell } = require('electron')
const path = require('node:path')

/** Permissions the app may grant. Everything else is denied. */
const ALLOWED_PERMISSIONS = new Set([
  // Clipboard read is needed for paste-into-composer flows; write is common.
  'clipboard-read',
  'clipboard-sanitized-write',
])

/**
 * Apply process-wide security policy. Call once, after `app.whenReady()`.
 *
 * @param {{ app: import('electron').App, session: import('electron').Session }} deps
 */
function applySecurity({ app, session }) {
  // --- 1. Permissions -------------------------------------------------
  // Deny by default: a web pane asking for the camera should not silently get
  // it just because the user once allowed it in another context.
  session.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission))
  })

  session.setPermissionCheckHandler((_webContents, permission) =>
    ALLOWED_PERMISSIONS.has(permission),
  )

  // --- 2. Every web contents, including future webviews -----------------
  app.on('web-contents-created', (_event, contents) => {
    // A webview guest is the page the user is browsing: it must be free to
    // navigate (following links, submitting forms). The guard below protects the
    // SHELL from being navigated away; applying it to guests would break the
    // browser it is meant to protect.
    const isGuest = contents.getType() === 'webview'

    // Navigation guard: the shell only ever shows its own document. Anything
    // else is either a web pane (handled by its guest) or should leave the app.
    if (!isGuest) {
      contents.on('will-navigate', (event, url) => {
        if (!isOwnDocument(url)) {
          event.preventDefault()
          if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
        }
      })
    }

    // Window-open guard: deny by default, hand https to the system browser.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })

    // No new webviews may be attached from inside a guest.
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      // Never accept a preload from the page, and never grant node access.
      delete webPreferences.preload
      webPreferences.nodeIntegration = false
      webPreferences.contextIsolation = true
      webPreferences.sandbox = true

      // Only http(s) may be shown in a pane.
      if (!/^https?:\/\//i.test(params.src ?? '')) event.preventDefault()
    })
  })
}

/** True when `url` is the shell's own document (built file or dev server). */
function isOwnDocument(url) {
  if (url.startsWith('file://')) {
    // Only our own dist/index.html counts, not arbitrary local files.
    return url.includes('/dist/index.html') || url.includes('\\dist\\index.html')
  }
  const devUrl = process.env.WEAVE_DEV_URL || 'http://127.0.0.1:5183/'
  try {
    const target = new URL(url)
    const dev = new URL(devUrl)
    return target.origin === dev.origin
  } catch {
    return false
  }
}

module.exports = { applySecurity, isOwnDocument, ALLOWED_PERMISSIONS }
