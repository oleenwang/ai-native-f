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
const jobs = require('./jobs.cjs')
const contentHash = require('./content-hash.cjs')
const gitStatus = require('./git-status.cjs')
const compareService = require('./compare.cjs')
const thumbnailService = require('./thumbnail.cjs')
const fsWatch = require('./fs-watch.cjs')
const quickSearchService = require('./quick-search-service.cjs')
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
    /* Windows 11 的 Mica 材质：让窗口背景透出桌面的微弱色调。
     *
     * 这是"看起来像原生应用"最直接的一步 —— 纯色窗口在任何主题下都是
     * 一块平板的深色矩形，而 Mica 给了它层次。需要 Win11 22H2+，
     * 旧系统上 Electron 会忽略这个选项（不会报错，只是没有效果）。
     *
     * 只有页面背景**不完全不透明**时才看得见 —— 见 tokens.css 里
     * 那几个 rgba 值。 */
    backgroundMaterial: 'mica',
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
  // 视频/音频也走这个协议（P2-2）。MIME 不对时 <video> 直接拒播，所以这几个
  // 不是"顺手加的"：没有它们，拖动进度条时的 206 就没有意义。
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
}

/**
 * 解析单段 `Range: bytes=…`。
 *
 * 返回值有三种：
 *   { kind: 'range', start, end }   → 206 + Content-Range
 *   { kind: 'unsatisfiable' }        → 416 + `Content-Range: bytes * / <size>`
 *   { kind: 'ignore' }               → 按 RFC 7233 忽略 Range，仍回 200 整份
 *
 * 为什么"语法不对就忽略"而不是 416：416 是**合法但取不到**（起点超过文件长度）。
 * 语法错误按规范必须当成没带 Range —— 浏览器发 `bytes=0-` 这类探测时，回 416
 * 会让它以为整个文件不可读。
 *
 * 多段 Range（`bytes=0-99,200-299`）这里不实现，直接忽略回 200：单段就够视频拖动
 * 用了，而 multipart/byteranges 的响应格式没有任何一方在这条链路上需要。
 *
 * @param {string | null} header
 * @param {number} size
 */
// Range 解析已抽到 electron/byte-range.cjs（便于单独变异测试）
const { parseByteRange } = require('./byte-range.cjs')


protocol.registerSchemesAsPrivileged([
  {
    scheme: 'weave-file',
    // corsEnabled 是给 fetch() 用的：光有 supportFetchAPI，跨源的 fetch 还是会被挡。
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    // 缩略图没有源文件可指（主进程生成的），所以单独一个 scheme。
    scheme: 'weave-thumb',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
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

  /* weave-file://local/<urlencoded 绝对路径> → 直接流式返回文件。
   *
   * 只允许 allowlist 内的路径（fsService.resolveSafe 是同一套规则），
   * 所以这个协议不比现有 IPC 更宽松 —— 它只是换了一条更快的传输通道。
   *
   * Range 支持（P2-2）：`Range: bytes=start-end` → 206 + `Content-Range`，
   * 越界 → 416。视频预览的 <video> 直接指向这个地址，拖动进度条时 Chromium
   * 只取需要的那一段，而不是把整段视频重下一遍。图片预览也走同一条路，只是
   * 图片通常一次性取完，Range 在这里不会额外做什么。
   *
   * 日志：WEAVE_RANGE_LOG=1 时把每次请求（含 Range 头与状态码）打到 stdout。
   * 验收脚本靠它证明"拖动进度条确实触发了新的分段请求"，平时不输出。 */
  protocol.handle('weave-file', async (request) => {
    try {
      const url = new URL(request.url)
      const target = decodeURIComponent(url.pathname.replace(/^\//, ''))
      const safe = fsService.resolveSafe(target)
      if (!safe.ok) return new Response('forbidden', { status: 403 })

      // 目录、被独占的文件：如实 404，而不是让 Chromium 等一个永远不来的 body。
      let stat
      try {
        stat = fs.statSync(safe.path)
      } catch {
        return new Response('not found', { status: 404 })
      }
      if (!stat.isFile()) return new Response('not a file', { status: 404 })

      const size = stat.size
      const mime = MIME_BY_EXT[path.extname(safe.path).toLowerCase()] ?? 'application/octet-stream'
      const rangeHeader = request.headers.get('range')
      const parsed = parseByteRange(rangeHeader, size)

      const logRequest = (status, detail) => {
        if (process.env.WEAVE_RANGE_LOG !== '1') return
        console.log(
          `WEAVE_FILE_REQ ${JSON.stringify({
            path: safe.path,
            range: rangeHeader ?? null,
            status,
            size,
            start: detail?.start ?? null,
            end: detail?.end ?? null,
          })}`,
        )
      }

      if (parsed.kind === 'unsatisfiable') {
        logRequest(416)
        return new Response('range not satisfiable', {
          status: 416,
          headers: {
            'content-range': `bytes */${size}`,
            'accept-ranges': 'bytes',
            'content-type': 'text/plain; charset=utf-8',
          },
        })
      }

      if (parsed.kind === 'range') {
        logRequest(206, parsed)
        const stream = fs.createReadStream(safe.path, { start: parsed.start, end: parsed.end })
        return new Response(Readable.toWeb(stream), {
          status: 206,
          headers: {
            'content-type': mime,
            'content-length': String(parsed.end - parsed.start + 1),
            'content-range': `bytes ${parsed.start}-${parsed.end}/${size}`,
            'accept-ranges': 'bytes',
            'cache-control': 'no-cache',
          // fetch() 是 cors 模式，没有这个头会直接 Failed to fetch（<img> 不受影响）。
          // 协议只服务 allowlist 内的路径，通配来源不会放宽可达范围。
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'content-range, content-length, accept-ranges',
          },
        })
      }

      // 没有 Range（或语法不可解析）：整份 200。仍然声明 accept-ranges，让
      // Chromium 知道下一次可以只取一段。
      logRequest(200)
      if (request.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': mime,
            'content-length': String(size),
            'accept-ranges': 'bytes',
            'cache-control': 'no-cache',
          // fetch() 是 cors 模式，没有这个头会直接 Failed to fetch（<img> 不受影响）。
          // 协议只服务 allowlist 内的路径，通配来源不会放宽可达范围。
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'content-range, content-length, accept-ranges',
          },
        })
      }
      const stream = fs.createReadStream(safe.path)
      return new Response(Readable.toWeb(stream), {
        headers: {
          'content-type': mime,
          'content-length': String(size),
          'accept-ranges': 'bytes',
          'cache-control': 'no-cache',
          // fetch() 是 cors 模式，没有这个头会直接 Failed to fetch（<img> 不受影响）。
          // 协议只服务 allowlist 内的路径，通配来源不会放宽可达范围。
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'content-range, content-length, accept-ranges',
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
  /* 耐久任务日志同样是全局一份：一次批量操作可以横跨多个目录，按目录存只会让
   * 切目录时丢失进度。configure 会顺带做崩溃恢复 —— 上次退出时还在 running 的
   * 任务会被标成 interrupted（理由：重启之后没有任何执行方还在为它干活）。
   * 任务的读写与状态机全在 jobs.cjs（纯 Node，可脱离桌面壳单测）。 */
  jobs.configure(path.join(app.getPath('userData'), 'jobs'))
  ipcMain.handle('weave:jobs:list', (_e, limit) => {
    try {
      return { ok: true, jobs: jobs.listJobs(limit) }
    } catch (error) {
      return { ok: false, jobs: [], error: String(error?.message ?? error) }
    }
  })
  ipcMain.handle('weave:jobs:cancel', (_e, id) => {
    try {
      return jobs.cancelJob(String(id ?? ''))
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  })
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

  /* 目录监听：外部改动（别的程序建/删文件）要能反映到界面。
   * 没有它就会出现资源管理器那个经典毛病 —— 列表不刷新，用户得手按 F5。 */
  ipcMain.handle('weave:fs:watch', (event, folder) =>
    fsWatch.watch(event.sender.id, folder, (changedFolder, reason) => {
      try {
        event.sender.send('weave:fs:changed', { folder: changedFolder, reason })
      } catch {
        /* 窗口已销毁 */
      }
    }),
  )
  /* 全局快速搜索：查开始菜单应用 + 已建索引的文件。
   * 不扫全盘 —— 扫盘要么慢，要么需要额外的索引服务。 */
  ipcMain.handle('weave:quick:launch', (_e, command) => quickSearchService.launchApp(command))

  ipcMain.handle('weave:quick:search', (_e, request) => {
    const folders = Array.isArray(request?.folders)
      ? request.folders.map((folder) => fsService.resolveSafe(folder)).filter((safe) => safe.ok).map((safe) => safe.path)
      : []
    return quickSearchService.globalSearch({ ...request, folders })
  })

  ipcMain.handle('weave:fs:unwatch', (event) => {
    fsWatch.stop(event.sender.id)
    return { ok: true }
  })
  ipcMain.handle('weave:fs:stat', (_event, target) => fsService.statEntry(target))
  ipcMain.handle('weave:fs:read', (_event, target, limit) => fsService.readText(target, limit))

  // Write channels. Each one re-checks the allowlist inside fs-service.
  /* 写操作成功后标记一次：让文件监听在 SELF_QUIET_MS 内不重复通知 ——
   * 界面已经自己刷新过了，再来一次只会闪一下并制造竞态。 */
  const selfWrite = (work) => {
    const result = work()
    if (result?.ok !== false) fsWatch.markSelfWrite()
    return result
  }
  ipcMain.handle('weave:fs:createFolder', (_e, dir, name) => selfWrite(() => fsService.createFolder(dir, name)))
  ipcMain.handle('weave:fs:rename', (_e, target, newName) => selfWrite(() => fsService.renameEntry(target, newName)))
  ipcMain.handle('weave:fs:move', (_e, paths, destDir) => selfWrite(() => fsService.moveEntries(paths, destDir)))
  ipcMain.handle('weave:fs:copy', (_e, paths, destDir) => fsService.copyEntries(paths, destDir))
  ipcMain.handle('weave:fs:trash', (_e, paths) => selfWrite(() => fsService.trashEntries(paths)))
  ipcMain.handle('weave:fs:undo', () => fsService.undoLast())
  ipcMain.handle('weave:fs:undoDepth', () => fsService.undoDepth())
  ipcMain.handle('weave:fs:readBinary', (_e, target, max) => fsService.readBinary(target, max))

  /* 内容标识与重复检测：只读。
   *
   * 算法是 Node 内置的 SHA-256（不是真 BLAKE3，原因见 content-hash.cjs 顶部：
   * 不引第三方依赖，而重复检测不需要抗攻击的哈希）。两个入口都在 content-hash
   * 内部再过一遍 allowlist —— 渲染层能浏览到哪里，哈希就只能算到哪里。 */
  ipcMain.handle('weave:hash:file', (_e, target) => contentHash.hashFile(target))
  ipcMain.handle('weave:hash:duplicates', (_e, request) =>
    contentHash.findDuplicates(request?.folder, {
      maxFiles: request?.maxFiles,
      maxDepth: request?.maxDepth,
    }),
  )

  /* Git 状态（P2-3）：只读。
   *
   * 路径先过 fs-service 的 allowlist —— 能浏览到哪里，才能问哪里的 Git 状态。
   * 结果形状里 `isRepo` / `gitAvailable` 是**分开的**两个事实：不是仓库（isRepo:false）
   * 和 找不到 git（gitAvailable:false）对用户是两件事，界面上必须分别如实说明，
   * 不能都显示成"没有改动"。异常在这里折成值，不让 invoke 抛出去。 */
  ipcMain.handle('weave:git:status', async (_e, target) => {
    const safe = fsService.resolveSafe(target)
    if (!safe.ok) {
      return {
        ok: false,
        folder: safe.path,
        isRepo: false,
        gitAvailable: true,
        entries: [],
        error: safe.reason,
        message: safe.reason,
      }
    }
    try {
      return await gitStatus.statusFor(safe.path)
    } catch (error) {
      return {
        ok: false,
        folder: safe.path,
        isRepo: false,
        gitAvailable: true,
        entries: [],
        error: String(error?.message ?? error),
        message: `读不到 Git 状态：${String(error?.message ?? error)}`,
      }
    }
  })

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

  /* 倒排索引：状态栏的「建索引」走这里。
   *
   * 扫描（上面的 ingest）写事件日志与投影；索引是另一份产物（.folder/index.json）。
   * 这条通道原来只有 MCP 工具能走，工具栏的「建索引」按钮必须走同一条路径，否则
   * 它只写事件、状态栏诚实地一直显示「未建索引」。
   *
   * 建索引是真实的长操作，所以接上耐久任务：开始前落一条任务，成功/失败都落成
   * 终态，界面（JobPanel）轮询 jobs 就能看到「在做什么、结果如何」，重启后也能
   * 看到上次是完成还是中断。
   *
   * 诚实的边界：index-service 的 buildIndex 是同步的，而且不在本次改动的写作用域
   * 内。因此取消只能在**开始前**生效；构建期间到达的取消请求不会被采纳（索引已经
   * 写盘，硬中断会留下半份索引），任务结果里会如实说明这一点，而不是假装取消了。 */
  ipcMain.handle('weave:index:build', async (_e, request) => {
    const safe = fsService.resolveSafe(request?.path)
    if (!safe.ok) return { ok: false, error: safe.reason }

    // 任务日志写失败不能反过来把「建索引」判成失败：它只是记录，不是前置条件。
    let jobId = null
    try {
      jobId = jobs.createJob({
        kind: 'index',
        title: `建立索引 · ${path.basename(safe.path) || safe.path}`,
        total: 0,
        meta: { folder: safe.path },
      })
      jobs.updateJob(jobId, { phase: '读取事件日志并构建倒排索引', detail: safe.path })
    } catch {
      jobId = null
    }

    if (jobId && jobs.isCancelled(jobId)) {
      try {
        jobs.markCancelled(jobId, '已取消：索引未开始构建')
      } catch {
        /* 记录失败不影响取消本身 */
      }
      return { ok: false, cancelled: true, error: '已取消（索引未开始构建）' }
    }

    try {
      const result = indexService.buildIndex(safe.path)
      if (jobId) {
        try {
          if (jobs.isCancelled(jobId)) {
            // 取消请求在同步构建期间到达：索引已经写完，不能假装没发生。
            jobs.finishJob(jobId, {
              ok: true,
              message: '索引已建成（取消请求在构建期间到达，未能中断；索引已写盘）',
            })
          } else {
            jobs.finishJob(jobId, {
              ok: true,
              message: `索引完成：${Number(result.docCount) || 0} 篇文档 / ${Number(result.termCount) || 0} 个 term`,
            })
          }
        } catch {
          /* 任务日志写不进去时，索引本身仍然是成功的 */
        }
      }
      return { ok: true, jobId, ...result }
    } catch (error) {
      if (jobId) {
        try {
          jobs.failJob(jobId, error)
        } catch {
          /* 同上 */
        }
      }
      return { ok: false, jobId, error: error.message }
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
