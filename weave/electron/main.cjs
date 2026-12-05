// Weave Electron main process.
//
// Three-process layout:
//   main      this file — window lifecycle, privileged decisions
//   preload   a minimal contextBridge surface, nothing else
//   renderer  the React app, built by Vite
//
// Security baseline: contextIsolation on, nodeIntegration off, sandbox on, and
// no remote module. The renderer can never touch Node or the filesystem
// directly; anything privileged goes through preload or the MCP layer.
//
// CommonJS on purpose: the package is "type": "module", and an ESM main file
// resolves `require('electron')` to the npm shim in this Electron version.

const { app, BrowserWindow, ipcMain, shell } = require('electron')
const path = require('node:path')
const fsService = require('./fs-service.cjs')

const isDev = process.env.WEAVE_DEV === '1'
const devUrl = process.env.WEAVE_DEV_URL || 'http://127.0.0.1:5183/'
const showWindow = process.env.WEAVE_SHOW !== '0'

// A stable userData directory is what makes the persistent session (and later
// a Cloudflare clearance) survive restarts.
if (process.env.WEAVE_USERDATA) {
  app.setPath('userData', process.env.WEAVE_USERDATA)
}

app.disableHardwareAcceleration()

/** @type {BrowserWindow | null} */
let mainWindow = null

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: showWindow,
    backgroundColor: '#14161a',
    title: 'Weave',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      spellcheck: false,
    },
  })

  // External links leave the app instead of navigating the shell.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (isDev) {
    void mainWindow.loadURL(devUrl)
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  console.log('WEAVE_WINDOW_READY')
}

app.whenReady().then(() => {
  // The renderer asks for file data over these channels; it never touches Node.
  // Every handler resolves through fs-service, which enforces the root allowlist.
  ipcMain.handle('weave:fs:roots', () => fsService.rootsSnapshot())
  ipcMain.handle('weave:fs:list', (_event, target) => fsService.listDirectory(target))
  ipcMain.handle('weave:fs:stat', (_event, target) => fsService.statEntry(target))
  ipcMain.handle('weave:fs:read', (_event, target, limit) => fsService.readText(target, limit))

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
