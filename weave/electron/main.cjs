// Weave Electron main process.
//
// Three-process layout:
//   main      this file 鈥?window lifecycle, privileged decisions
//   preload   a minimal contextBridge surface, nothing else
//   renderer  the React app, built by Vite
//
// Security baseline: contextIsolation on, nodeIntegration off, sandbox on, and
// no remote module. The renderer can never touch Node or the filesystem
// directly; anything privileged goes through preload or the MCP layer.
//
// CommonJS on purpose: the package is "type": "module", and an ESM main file
// resolves `require('electron')` to the npm shim in this Electron version.

const { app, BrowserWindow, ipcMain, net, protocol, session, shell } = require('electron')
const fs = require('node:fs')
const { Readable } = require('node:stream')
const path = require('node:path')
const fsService = require('./fs-service.cjs')
const browserDriver = require('./browser-driver.cjs')
const mcpTools = require('./mcp-tools.cjs')
const mcpBridge = require('./mcp-bridge.cjs')
const pluginHost = require('./plugin-host.cjs')
const searchService = require('./search-service.cjs')
const ingest = require('./ingest.cjs')
const indexService = require('./index-service.cjs')
const aiProviders = require('./ai-providers.cjs')
const auditLog = require('./audit-log.cjs')
const undoLog = require('./undo-log.cjs')
const compareService = require('./compare.cjs')
const thumbnailService = require('./thumbnail.cjs')
const previewExtra = require('./preview-extra.cjs')
const { applySecurity } = require('./security.cjs')

const isDev = process.env.WEAVE_DEV === '1'

/**
 * 应用自己的版本号。
 *
 * 不能用 `app.getVersion()`：未打包时 Electron 报的是它自己的版本（45.6.1），
 * 于是更新检查会拿 45.6.1 去和 release 的 0.2.1 比，永远说"已是最新"。
 * 读 package.json 才是唯一可靠来源，打包前后行为也一致。
 */
function appVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
    if (typeof pkg.version === 'string' && pkg.version) return pkg.version
  } catch {
    /* 落到下面的兜底 */
  }
  return app.getVersion()
}

/* Pin the app name before anything reads userData.
 *
 * Unpackaged, Electron derives the name from the `electron` package rather than
 * ours, so the dev build wrote its state to `%APPDATA%\Electron` while the
 * packaged build used `%APPDATA%\Weave`. The MCP forwarder only looks for the
 * descriptor under the product name, so a client connecting to a dev build found
 * a stale `mcp.json` from some earlier session and failed with ECONNREFUSED —
 * a confusing failure with no visible cause. One name, one folder. */
app.setName('Weave')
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
/** @type {{ stop: () => Promise<void> } | null} */
let mcpBridgeHandle = null

/* ---------------------------------------------------------------------------
 * Window geometry persistence
 *
 * Window size and position are process state, not renderer state, so they live
 * beside the userData directory rather than in localStorage. A corrupt or
 * unreadable file just means "start with defaults".
 * ------------------------------------------------------------------------- */

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState() {
  try {
    const raw = fs.readFileSync(windowStatePath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (
      Number.isFinite(parsed?.width) &&
      Number.isFinite(parsed?.height) &&
      parsed.width >= 900 &&
      parsed.height >= 600
    ) {
      return parsed
    }
  } catch {
    /* absent or invalid: use defaults */
  }
  return null
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return
  try {
    const bounds = win.getNormalBounds()
    fs.writeFileSync(
      windowStatePath(),
      JSON.stringify({ ...bounds, maximized: win.isMaximized() }, null, 2),
    )
  } catch {
    /* a full or read-only disk must not break the app */
  }
}

function createWindow() {
  const saved = loadWindowState()
  mainWindow = new BrowserWindow({
    width: saved?.width ?? 1440,
    height: saved?.height ?? 900,
    ...(Number.isFinite(saved?.x) && Number.isFinite(saved?.y) ? { x: saved.x, y: saved.y } : {}),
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

  if (saved?.maximized) mainWindow.maximize()

  // Persist geometry on the events that change it, debounced so dragging a
  // window edge does not write a file per frame.
  let saveTimer = null
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => saveWindowState(mainWindow), 400)
  }
  mainWindow.on('resize', scheduleSave)
  mainWindow.on('move', scheduleSave)
  mainWindow.on('close', () => saveWindowState(mainWindow))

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

/* 图片走自定义协议，不再把整张图 base64 塞过 IPC。
 *
 * 为什么：实测一张 5MB 的图，base64 编码 + IPC 序列化要 37ms，还要多传 33%
 * 的字节；照片墙 20 张就是 700ms 以上的纯开销。而 Pulse 是原生直接读、解码、
 * 缓存位图 —— 这就是它预览"更跟手"的架构原因。
 *
 * 注册成特权 scheme 之后，渲染层写 <img src="weave-file://local/...">，
 * 由 Chromium 自己流式加载、解码、进内存缓存，主线程完全不参与搬运。
 * 路径仍然过 fsService.resolveSafe：协议不等于放开权限。
 */
/** 自定义协议要自己给 MIME，否则 Chromium 不认图片类型。 */
const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'weave-file',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
  {
    // 缩略图没有源文件可指（主进程生成的），所以单独一个 scheme。
    scheme: 'weave-thumb',
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
])

app.whenReady().then(() => {
  // Security policy first: permissions, navigation, window-open, webview attach.
  applySecurity({ app, session: session.defaultSession })

  /* weave-file://local/<urlencoded 绝对路径> → 直接流式返回文件。
   *
   * 只允许 allowlist 内的路径（fsService.resolveSafe 是同一套规则），
   * 所以这个协议不比现有 IPC 更宽松 —— 它只是换了一条更快的传输通道。
   * 用 net.fetch + pathToFileURL 而不是手写读流：Electron 会带上 Range 支持
   * 和正确的 MIME，Chromium 那边就能增量解码。 */
  /* weave-thumb://local/<encoded path>?w=<尺寸> → 主进程生成的缩略图字节。
   *
   * 原来缩略图也走 dataUrl 过 IPC：照片墙 20 张图 = 20 次 base64 编码 + 20 次
   * 大字符串序列化。现在只给 Chromium 一个地址，它自己请求、解码、缓存 ——
   * 主线程和 IPC 完全不参与。 */
  protocol.handle('weave-thumb', async (request) => {
    try {
      const url = new URL(request.url)
      const target = decodeURIComponent(url.pathname.replace(/^\//, ''))
      const size = Number.parseInt(url.searchParams.get('w') ?? '', 10)
      const result = await thumbnailService.thumbnailBuffer(
        target,
        Number.isFinite(size) && size > 0 ? size : 192,
      )
      if (!result.ok || !result.data) {
        // 让 <img> 走 onerror，而不是返回一张"成功但空白"的图 —— 界面要能
        // 区分"没有缩略图"和"图是透明的"。
        return new Response('no thumbnail', { status: 404 })
      }
      return new Response(result.data, {
        headers: { 'content-type': result.mime, 'cache-control': 'no-cache' },
      })
    } catch {
      return new Response('not found', { status: 404 })
    }
  })

  protocol.handle('weave-file', async (request) => {
    try {
      const url = new URL(request.url)
      const target = decodeURIComponent(url.pathname.replace(/^\//, ''))
      const safe = fsService.resolveSafe(target)
      if (!safe.ok) return new Response('forbidden', { status: 403 })
      // 用流而不是 net.fetch(file:)：后者在自定义协议里拿不到内容。
      // 流式返回意味着大图不会被整份读进内存再复制一次。
      const stream = fs.createReadStream(safe.path)
      return new Response(Readable.toWeb(stream), {
        headers: {
          'content-type': MIME_BY_EXT[path.extname(safe.path).toLowerCase()] ?? 'application/octet-stream',
          'cache-control': 'no-cache',
        },
      })
    } catch {
      return new Response('not found', { status: 404 })
    }
  })

  /* ---- MCP: expose Weave to any MCP client -----------------------------
   * The app holds the state, so the stdio forwarder asks the app through a
   * loopback endpoint guarded by a per-run token. Renderer-side context and the
   * action table are reached by evaluating a function the renderer publishes.
   * -------------------------------------------------------------------- */
  /* Evaluate in the renderer, tolerating a renderer that is still booting.
   *
   * The bridge now starts before `did-finish-load`, so the first calls can
   * arrive while the UI is still mounting and the published hooks are not there
   * yet. Retrying briefly turns that race into a short wait instead of an error
   * the caller has to understand. */
  const runInRenderer = async (expression, waitMs = 6000) => {
    const deadline = Date.now() + waitMs
    let lastError = null

    while (Date.now() < deadline) {
      if (!mainWindow || mainWindow.isDestroyed()) return null
      try {
        // Wrap in an async IIFE so the result is always a settled value, even
        // when the published function is async.
        const value = await mainWindow.webContents.executeJavaScript(
          `(async () => (${expression}))()`,
          true,
        )
        if (value !== null && value !== undefined) return value
      } catch (error) {
        lastError = error
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }

    if (lastError) console.error(`renderer call failed: ${lastError.message}`)
    return null
  }

  // Recent MCP tool calls, shown in the assistant panel so the user can see what
  // an external assistant is doing. Vendor-neutral: it is just the call log.
  const mcpActivity = []

  mcpTools.bind({
    getContext: async () => {
      const context = await runInRenderer('window.__weaveGetContext ? window.__weaveGetContext() : null')
      return (
        context ?? {
          note: '界面上下文尚未就绪',
          drivablePanes: browserDriver.listPanes(),
        }
      )
    },
    runAction: async (action, args) => {
      const result = await runInRenderer(
        `window.__weaveRunAction ? window.__weaveRunAction(${JSON.stringify(action)}, ${JSON.stringify(args ?? {})}) : null`,
      )
      return result ?? { ok: false, message: '界面尚未就绪，无法执行动作' }
    },
    onActivity: (record) => {
      mcpActivity.unshift(record)
      if (mcpActivity.length > 50) mcpActivity.length = 50
      // Push to the panel when it is open.
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('weave:mcp:activity', record)
      }
    },
    reveal: async (target, select) => {
      return runInRenderer(
        `window.__weaveReveal ? window.__weaveReveal(${JSON.stringify(target)}, ${select ? 'true' : 'false'}) : null`,
      )
    },
  })

  /* AI 客户端接入：检测 + 一键写配置。
   *
   * 写的是别的应用的配置文件，所以只做**追加/删除我们那一条**，不动其它内容；
   * 失败一律返回结构化错误，不抛。 */
  /* AI provider 是插件（一份 JSON 声明"怎么接进那个工具"），Weave 只实现几种
   * 格式写入器，认格式不认品牌。某个工具改了配置格式 → 改它那份 JSON 即可。 */
  ipcMain.handle('weave:ai:list', () => aiProviders.listProviders(app.getPath('userData')))
  ipcMain.handle('weave:ai:install', (_e, id) =>
    aiProviders.installProvider(app.getPath('userData'), String(id ?? '')),
  )
  ipcMain.handle('weave:ai:uninstall', (_e, id) =>
    aiProviders.uninstallProvider(app.getPath('userData'), String(id ?? '')),
  )
  ipcMain.handle('weave:ai:installFromUrl', (_e, url) =>
    aiProviders.installFromUrl(app.getPath('userData'), String(url ?? '')),
  )

  /* 撤销（可逆操作记录）与 AI 审计。
   *
   * 撤销历史是**全局**的（存在应用自己的 userData 下），不再按文件夹各存一份 ——
   * 否则 Ctrl+Z 只认当前目录，而 AI 的操作本来就跨目录。
   * folder 参数仍然要过 fs-service 的 allowlist：它进记录用于显示，而且撤销
   * 动的是磁盘上的真实路径，能浏览到哪里才允许撤回到哪里。
   * 记录的写入与撤销语义全在 undo-log.cjs（纯 Node，可脱离桌面壳单测）。
   *
   * 审计是只读的：谁在何时对哪个目标做了什么、结果如何。看不到的审计等于没有
   * 审计，所以把 audit-log.cjs 的读取也放出来给渲染层。 */
  undoLog.configure(path.join(app.getPath('userData'), 'undo'))
  ipcMain.handle('weave:undo:record', (_e, folder, entry) => {
    const safe = fsService.resolveSafe(folder)
    if (!safe.ok) return { ok: false, error: safe.reason }
    return undoLog.record(safe.path, entry)
  })
  ipcMain.handle('weave:undo:list', (_e, folder, limit) => {
    // folder 只用来校验调用方在允许范围内；列表本身是全局的。
    if (folder) {
      const safe = fsService.resolveSafe(folder)
      if (!safe.ok) return { ok: false, error: safe.reason, entries: [] }
    }
    return { ok: true, entries: undoLog.list(undefined, limit) }
  })
  ipcMain.handle('weave:undo:undo', (_e, folder, id) => {
    if (folder) {
      const safe = fsService.resolveSafe(folder)
      if (!safe.ok) return { ok: false, kind: null, message: safe.reason }
    }
    return undoLog.undo(undefined, String(id ?? ''))
  })
  ipcMain.handle('weave:audit:recent', (_e, limit) => {
    const max = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : 50
    return { ok: true, entries: auditLog.recent(max) }
  })

  ipcMain.handle('weave:mcp:activity', () => mcpActivity)
  ipcMain.handle('weave:mcp:config', () => ({
    // The snippet any client pastes; identical for every vendor.
    scriptPath: path.join(__dirname, '..', 'weave-mcp.cjs'),
    enabled: Boolean(mcpBridgeHandle),
    port: mcpBridgeHandle?.port ?? null,
    /* How an external client should launch the forwarder.
     *
     * `node` is the obvious answer and the wrong default here: plenty of Windows
     * machines have no node on PATH (this one did not), so the pasted config
     * would fail with "command not found" for a reason the user cannot see.
     * Weave's own executable is an Electron binary, and Electron can run a plain
     * script when ELECTRON_RUN_AS_NODE is set — so this needs zero prerequisites. */
    runner: {
      command: app.getPath('exe'),
      env: { ELECTRON_RUN_AS_NODE: '1' },
      note: '用 Weave 自带的 Electron 当 Node 跑，不需要另外装 Node.js',
    },
    // Kept for anyone who prefers a system node.
    nodeAlternative: { command: 'node', args: [] },
  }))

  // Plugins live beside the app's data so they survive updates and are easy to
  // find. Each is a folder with a plugin.json; see plugin-host.cjs.
  pluginHost.setRoot(path.join(app.getPath('userData'), 'plugins'))

  ipcMain.handle('weave:plugins:list', () =>
    pluginHost.discover().map((plugin) => ({
      id: plugin.id,
      dir: plugin.dir,
      name: plugin.manifest?.name ?? plugin.id,
      version: plugin.manifest?.version ?? null,
      description: plugin.manifest?.description ?? '',
      enabled: plugin.enabled,
      valid: plugin.valid,
      errors: plugin.errors ?? [],
      hasMcp: plugin.hasMcp,
      hasPanel: plugin.hasPanel,
      panel: plugin.manifest?.panel
        ? {
            title: plugin.manifest.panel.title,
            // Resolve to an absolute file:// URL; security.cjs allows exactly
            // the plugin directory for this.
            url: require('node:url').pathToFileURL(
              path.join(plugin.dir, String(plugin.manifest.panel.url)),
            ).href,
          }
        : null,
      // Tool names are sanitised (a plugin id may contain '-' or '.'), so the
      // prefix must be sanitised the same way or the filter silently matches
      // nothing.
      tools: pluginHost
        .pluginTools()
        .filter((tool) => tool.name.startsWith(`weave_plugin_${String(plugin.id).replace(/[^a-zA-Z0-9_]/g, '_')}_`))
        .map((t) => t.name),
    })),
  )
  ipcMain.handle('weave:plugins:setEnabled', (_e, id, enabled) => pluginHost.setEnabled(id, enabled))
  ipcMain.handle('weave:plugins:reload', () => pluginHost.startAll())
  ipcMain.handle('weave:plugins:root', () => pluginHost.root())

  // Start enabled plugins once the window exists; failures are reported per
  // plugin, never fatal to the app.
  void pluginHost
    .startAll()
    .then((report) => console.log(`WEAVE_PLUGINS_READY ${JSON.stringify(report)}`))
    .catch((error) => console.error(`plugin start failed: ${error.message}`))

  // The renderer asks for file data over these channels; it never touches Node.
  // Every handler resolves through fs-service, which enforces the root allowlist.
  ipcMain.handle('weave:fs:roots', () => fsService.rootsSnapshot())
  ipcMain.handle('weave:fs:list', (_event, target) => fsService.listDirectory(target))
  ipcMain.handle('weave:fs:stat', (_event, target) => fsService.statEntry(target))
  ipcMain.handle('weave:fs:read', (_event, target, limit) => fsService.readText(target, limit))

  // Write channels. Each one re-checks the allowlist inside fs-service.
  ipcMain.handle('weave:fs:createFolder', (_e, dir, name) => fsService.createFolder(dir, name))
  ipcMain.handle('weave:fs:rename', (_e, target, newName) => fsService.renameEntry(target, newName))
  ipcMain.handle('weave:fs:move', (_e, paths, destDir) => fsService.moveEntries(paths, destDir))
  ipcMain.handle('weave:fs:copy', (_e, paths, destDir) => fsService.copyEntries(paths, destDir))
  ipcMain.handle('weave:fs:trash', (_e, paths) => fsService.trashEntries(paths))
  ipcMain.handle('weave:fs:undo', () => fsService.undoLast())
  ipcMain.handle('weave:fs:undoDepth', () => fsService.undoDepth())
  ipcMain.handle('weave:fs:readBinary', (_e, target, max) => fsService.readBinary(target, max))

  // Thumbnails and image metadata for the wall / icon / content views. The
  // renderer asks per entry, so both handlers are cheap on a cache hit; both
  // re-check the allowlist inside the thumbnail service.
  ipcMain.handle('weave:fs:thumbnail', (_e, target, maxSize) => thumbnailService.thumbnail(target, maxSize))
  ipcMain.handle('weave:fs:imageInfo', (_e, target) => thumbnailService.imageMetadata(target))

  /* PDF / archive / video previews.
   *
   * These return metadata only — never bytes and never a `file://` URL — so a
   * local path can never end up as an `src` in the renderer (the document CSP
   * forbids it, and building such a URL would be a security escape hatch).
   * "Open it properly" means handing the file to the OS, and `openPath` re-checks
   * the allowlist before it does. */
  ipcMain.handle('weave:preview:pdf', (_e, target) => previewExtra.pdfInfo(target))
  ipcMain.handle('weave:preview:archive', (_e, target) => previewExtra.archiveList(target))
  ipcMain.handle('weave:preview:video', (_e, target) => previewExtra.videoInfo(target))
  // Office documents: docx/xlsx are ZIP + XML, parsed into text and tables here.
  ipcMain.handle('weave:preview:office', (_e, target) => previewExtra.officeInfo(target))
  ipcMain.handle('weave:preview:open', (_e, target) => previewExtra.openPath(target))

  // File search streams hits back as events so results appear while walking.
  ipcMain.handle('weave:fs:search', (event, request) => {
    const sender = event.sender
    return searchService.start({
      id: request?.id,
      root: request?.root,
      query: request?.query,
      maxResults: request?.maxResults,
      onHit: (entry) => {
        if (!sender.isDestroyed()) sender.send('weave:fs:searchHit', { id: request?.id, entry })
      },
      onDone: (summary) => {
        if (!sender.isDestroyed()) sender.send('weave:fs:searchDone', summary)
      },
    })
  })
  ipcMain.handle('weave:fs:searchCancel', (_e, id) => searchService.cancel(id))

  /* 目录对比与文本差异：只读。
   *
   * 路径先过 fs-service 的 allowlist，再进 compare.cjs（它也会自己 resolveSafe，
   * 这里是第二道门而不是唯一一道）。对比的递归、状态判定与行级 LCS 都在
   * compare.cjs，主进程只负责转发，避免把同一套规则复制两遍。 */
  ipcMain.handle('weave:fs:compareDirs', (_e, request) => {
    const left = fsService.resolveSafe(request?.left)
    if (!left.ok) return { ok: false, side: 'left', error: left.reason }
    const right = fsService.resolveSafe(request?.right)
    if (!right.ok) return { ok: false, side: 'right', error: right.reason }
    return compareService.compareDirs(left.path, right.path, {
      maxDepth: request?.maxDepth,
      maxEntries: request?.maxEntries,
    })
  })
  ipcMain.handle('weave:fs:diffText', (_e, request) => {
    const left = fsService.resolveSafe(request?.left)
    if (!left.ok) return { ok: false, side: 'left', reason: 'not-allowed', error: left.reason }
    const right = fsService.resolveSafe(request?.right)
    if (!right.ok) return { ok: false, side: 'right', reason: 'not-allowed', error: right.reason }
    return compareService.diffText(left.path, right.path)
  })

  /* 本地摄入管道：目录 → 事件日志 → 可检索投影。
   *
   * 路径先过 fs-service 的 allowlist：渲染层能浏览到哪里，摄入就只能在同一边界内。
   * 界面与 MCP 若各用一套边界，迟早会分叉成"某个入口能写、另一个不能"。
   *
   * handle 可以返回 Promise，扫描是异步入口（内部串行化）；失败翻译成值而不是让
   * ipcRenderer.invoke 抛一个调用方读不懂的异常。 */
  ipcMain.handle('weave:ingest:scan', (_e, request) => {
    const safe = fsService.resolveSafe(request?.path)
    if (!safe.ok) return { ok: false, error: safe.reason }
    return ingest
      .scanFolder(safe.path, { maxEntries: request?.maxEntries })
      .catch((error) => ({ ok: false, error: error.message }))
  })
  ipcMain.handle('weave:ingest:watch', (_e, request) => {
    const safe = fsService.resolveSafe(request?.path)
    if (!safe.ok) return { ok: false, error: safe.reason }
    try {
      return ingest.setWatching(safe.path, request?.enabled !== false, {
        intervalMs: request?.intervalMs,
      })
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })
  ipcMain.handle('weave:ingest:watchState', (_e, request) => ingest.watchStatus(request?.path))

  /* Inverted index.
   *
   * The scan above writes the event log and the projection; the index is a
   * separate artifact (.folder/index.json) and only the MCP tools could build
   * it until now. The toolbar's "建索引" button needs the same path, otherwise
   * it writes events and the status bar honestly keeps saying "未建索引". */
  ipcMain.handle('weave:index:build', (_e, request) => {
    const safe = fsService.resolveSafe(request?.path)
    if (!safe.ok) return { ok: false, error: safe.reason }
    try {
      const result = indexService.buildIndex(safe.path)
      return { ok: true, ...result }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })
  ipcMain.handle('weave:index:status', (_e, request) => {
    const safe = fsService.resolveSafe(request?.path)
    if (!safe.ok) return { ok: false, error: safe.reason }
    try {
      return { ok: true, ...indexService.indexStatus(safe.path) }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })
  ipcMain.handle('weave:index:search', (_e, request) => {
    const safe = fsService.resolveSafe(request?.path)
    if (!safe.ok) return { ok: false, error: safe.reason }
    try {
      return {
        ok: true,
        results: indexService.searchIndex(safe.path, String(request?.query ?? ''), {
          limit: request?.limit,
        }),
      }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })

  // Browser driver: the renderer maps panes to their guest webContents, and the
  // main process drives those guests. Same page the user sees, no second browser.
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') browserDriver.trackGuest(contents)
  })
  ipcMain.handle('weave:browser:registerPane', (_e, paneId, guestId) => browserDriver.registerPane(paneId, guestId))
  ipcMain.handle('weave:browser:unregisterPane', (_e, paneId) => browserDriver.unregisterPane(paneId))
  ipcMain.handle('weave:browser:eval', (_e, paneId, expression) => browserDriver.evaluate(paneId, expression))
  ipcMain.handle('weave:browser:navigate', (_e, paneId, url) => browserDriver.navigate(paneId, url))
  ipcMain.handle('weave:browser:state', (_e, paneId) => browserDriver.state(paneId))
  ipcMain.handle('weave:browser:listPanes', () => browserDriver.listPanes())
  ipcMain.handle('weave:browser:snapshot', (_e, paneId) => browserDriver.snapshot(paneId))
  ipcMain.handle('weave:browser:click', (_e, paneId, index) => browserDriver.click(paneId, index))
  ipcMain.handle('weave:browser:type', (_e, paneId, index, text) => browserDriver.typeInto(paneId, index, text))
  ipcMain.handle('weave:browser:extract', (_e, paneId, spec) => browserDriver.extract(paneId, spec))
  ipcMain.handle('weave:browser:table', (_e, paneId, selector) => browserDriver.table(paneId, selector))
  ipcMain.handle('weave:browser:capture', (_e, paneId, format) => browserDriver.capture(paneId, format))
  ipcMain.handle('weave:browser:challenge', (_e, paneId) => browserDriver.challenge(paneId))
  ipcMain.handle('weave:browser:fill', (_e, paneId, fields) => browserDriver.fillForm(paneId, fields))
  ipcMain.handle('weave:browser:submit', (_e, paneId, target) => browserDriver.submit(paneId, target))

  // Domain policy: allow/deny lists and the per-domain rate window.
  const domainPolicy = require('./domain-policy.cjs')
  ipcMain.handle('weave:policy:get', () => domainPolicy.snapshot())
  ipcMain.handle('weave:policy:set', (_e, next) => domainPolicy.configure(next))
  ipcMain.handle('weave:policy:check', (_e, url) => domainPolicy.check(url))

  // Saving a capture writes under <Documents>/Weave/data/<host>/.
  ipcMain.handle('weave:fs:saveCapture', (_e, request) => fsService.saveCapture(request))
  ipcMain.handle('weave:fs:outputRoot', () => fsService.outputRoot())

  /* Update check. The repo is private, so a token is required; it comes from
   * settings (or the environment for dev builds). Read-only: this never
   * downloads or installs anything. */
  ipcMain.handle('weave:app:checkUpdate', async () => {
    const updater = require('./updater.cjs')
    const version = appVersion()
    let token = ''
    try {
      const cfgPath = path.join(app.getPath('userData'), 'update.json')
      if (fs.existsSync(cfgPath)) token = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).token ?? ''
    } catch {
      /* 没有配置就匿名查，公开仓库仍可用 */
    }
    return updater.checkForUpdate({
      owner: 'oleenwang',
      repo: 'ai-native-f',
      currentVersion: version,
      token: token || undefined,
      timeoutMs: 8000,
    })
  })
  ipcMain.handle('weave:app:version', () => appVersion())
  /* 私有仓库的更新检查需要只读 token。界面上必须能填 —— 否则 checkUpdate
   * 永远返回 404，而用户看不到原因。 */
  ipcMain.handle('weave:app:setUpdateToken', (_e, token) => {
    try {
      const cfgPath = path.join(app.getPath('userData'), 'update.json')
      const current = fs.existsSync(cfgPath)
        ? JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
        : {}
      const value = String(token ?? '').trim()
      if (value) current.token = value
      else delete current.token
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
      fs.writeFileSync(cfgPath, JSON.stringify(current, null, 2), 'utf8')
      return { ok: true, hasToken: Boolean(value) }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  })
  ipcMain.handle('weave:app:hasUpdateToken', () => {
    try {
      const cfgPath = path.join(app.getPath('userData'), 'update.json')
      if (!fs.existsSync(cfgPath)) return false
      return Boolean(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).token)
    } catch {
      return false
    }
  })
  ipcMain.handle('weave:app:openExternal', (_e, url) => {
    if (!/^https?:\/\//i.test(String(url ?? ''))) return false
    void shell.openExternal(String(url))
    return true
  })

  createWindow()

  /* Start the MCP bridge as soon as the window exists.
   *
   * It used to wait for `did-finish-load` so the renderer's action table would
   * already be published. That made readiness depend on how fast the renderer
   * boots — which now varies enough that clients timed out waiting for the
   * descriptor. Starting early is safe because the renderer-dependent calls
   * retry internally (see runInRenderer) instead of failing on the first try. */
  const startBridge = () => {
    if (process.env.WEAVE_MCP === '0') return
    void mcpBridge
      .start({ userDataPath: app.getPath('userData'), dispatch: mcpTools.dispatch })
      .then((bridge) => {
        mcpBridgeHandle = bridge
        console.log(`WEAVE_MCP_READY ${bridge.port}`)
      })
      .catch((error) => {
        console.error(`MCP bridge failed to start: ${error.message}`)
      })
  }

  startBridge()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  // 摄入的轮询定时器已经 unref 过，但显式停表仍然是对的：让"正在监视"变成明确的
  // 结束动作，而不是随进程消失。
  ingest.stopAllWatches()
  if (mcpBridgeHandle) void mcpBridgeHandle.stop()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
