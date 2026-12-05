// Minimal Electron app for the P0.1 spike: one <webview> showing a page.
//
// CommonJS on purpose: the project is "type": "module", and in this Electron
// version `import { app } from 'electron'` from an ESM main file resolves to
// the npm shim instead of the runtime's built-in module.

const { app, BrowserWindow } = require('electron')
const path = require('node:path')

const target = process.env.WEAVE_SPIKE_URL || 'https://example.com/'

app.disableHardwareAcceleration()

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: process.env.WEAVE_SPIKE_SHOW === '1',
    webPreferences: {
      // Required for <webview>; the spike needs the tag enabled.
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  win.loadFile(path.join(__dirname, 'index.html'), { query: { url: target } })

  // Report readiness on stdout so the probe knows when the guest exists.
  console.log('SPIKE_WINDOW_READY')
})

app.on('window-all-closed', () => app.quit())
