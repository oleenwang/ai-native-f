// P0.4 spike: does a persistent webview partition survive an app restart?
//
// This replaces the original "export cookies from webview to Playwright"
// question: P0.1 proved the webview guest is CDP-drivable in the same browser,
// so nothing needs exporting. What the product actually depends on is whether
// the session persists — that is the mechanism behind reusing a Cloudflare
// clearance cookie across runs.
//
// Two phases, run as two separate app launches with the same userData dir:
//   WEAVE_SPIKE_PHASE=set   -> write a cookie into persist:weave
//   WEAVE_SPIKE_PHASE=read  -> read cookies from persist:weave
//
// CommonJS: the project is "type": "module" and ESM main files mis-resolve
// `require('electron')` in this Electron version.

const { app, BrowserWindow, session } = require('electron')
const path = require('node:path')

const PARTITION = 'persist:weave'
const PHASE = process.env.WEAVE_SPIKE_PHASE || 'read'
const COOKIE_NAME = 'weave_probe'
const COOKIE_VALUE = 'persisted_ok'

if (process.env.WEAVE_SPIKE_USERDATA) {
  app.setPath('userData', process.env.WEAVE_SPIKE_USERDATA)
}

app.disableHardwareAcceleration()

function marker(kind, payload) {
  console.log('SPIKE_' + kind + ' ' + JSON.stringify(payload))
}

app.whenReady().then(async () => {
  const ses = session.fromPartition(PARTITION)

  if (PHASE === 'set') {
    // Use a real site's origin so the cookie has a normal shape.
    await ses.cookies.set({
      url: 'https://example.com/',
      name: COOKIE_NAME,
      value: COOKIE_VALUE,
      expirationDate: Math.floor(Date.now() / 1000) + 3600,
      path: '/',
      secure: true,
      httpOnly: false,
    })
    const after = await ses.cookies.get({ domain: 'example.com' })
    marker('SET', { count: after.length, names: after.map((c) => c.name) })
    app.quit()
    return
  }

  // read phase: also mount the actual webview so we exercise the same session
  // the product would use, not a bare session object.
  const win = new BrowserWindow({
    width: 900,
    height: 600,
    show: false,
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false },
  })
  await win.loadFile(path.join(__dirname, 'index.html'))

  const cookies = await ses.cookies.get({ domain: 'example.com' })
  const probe = cookies.find((c) => c.name === COOKIE_NAME)
  marker('READ', {
    userData: app.getPath('userData'),
    partition: PARTITION,
    cookieCount: cookies.length,
    names: cookies.map((c) => c.name),
    probeValue: probe ? probe.value : null,
  })

  app.quit()
})

app.on('window-all-closed', () => app.quit())
