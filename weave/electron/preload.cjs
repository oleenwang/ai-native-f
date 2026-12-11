// Weave preload: the only bridge between the sandboxed renderer and the host.
//
// Keep this surface deliberately tiny. Everything exposed here is reachable by
// any script running in the renderer, so it must be a fixed, non-generic API 鈥?// never `ipcRenderer` itself, never a way to reach arbitrary paths or modules.
//
// The filesystem channels are narrow verbs, not a general "invoke this channel"
// escape hatch, and the main process independently re-checks every path.

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('weave', {
  /** Which runtime the renderer is inside, so the UI can adapt. */
  runtime: {
    platform: process.platform,
    isElectron: true,
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  },

  /** Read-only filesystem access for the file panes and the preview panel. */
  fs: {
    roots: () => ipcRenderer.invoke('weave:fs:roots'),
    list: (path) => ipcRenderer.invoke('weave:fs:list', path),
    stat: (path) => ipcRenderer.invoke('weave:fs:stat', path),
    read: (path, limit) => ipcRenderer.invoke('weave:fs:read', path, limit),
    readBinary: (path, max) => ipcRenderer.invoke('weave:fs:readBinary', path, max),
    // A small data URL for the wall / icon views, plus the pixel size and EXIF
    // summary the content view shows. Both are validated against the same
    // allowlist as the channels above.
    thumbnail: (path, maxSize) => ipcRenderer.invoke('weave:fs:thumbnail', path, maxSize),
    imageInfo: (path) => ipcRenderer.invoke('weave:fs:imageInfo', path),
    /* 监听当前目录的外部改动。回调收到 { folder, reason }。 */
    watch: (path) => ipcRenderer.invoke('weave:fs:watch', path),
    unwatch: () => ipcRenderer.invoke('weave:fs:unwatch'),
    onChanged: (handler) => {
      const listener = (_event, payload) => handler(payload)
      ipcRenderer.on('weave:fs:changed', listener)
      return () => ipcRenderer.removeListener('weave:fs:changed', listener)
    },
  },

  /**
   * Previews for formats that are not images or plain text: PDF, archives,
   * video and Office documents. The main process returns metadata/content only —
   * no bytes, no `file://` URL — and `open` hands the file to the system
   * application instead of letting the page load it.
   */
  preview: {
    pdfInfo: (path) => ipcRenderer.invoke('weave:preview:pdf', path),
    archiveList: (path) => ipcRenderer.invoke('weave:preview:archive', path),
    videoInfo: (path) => ipcRenderer.invoke('weave:preview:video', path),
    officeInfo: (path) => ipcRenderer.invoke('weave:preview:office', path),
    open: (path) => ipcRenderer.invoke('weave:preview:open', path),
  },

  /** Mutating filesystem operations. The main process re-validates every path. */
  fsWrite: {
    createFolder: (dir, name) => ipcRenderer.invoke('weave:fs:createFolder', dir, name),
    rename: (target, newName) => ipcRenderer.invoke('weave:fs:rename', target, newName),
    move: (paths, destDir) => ipcRenderer.invoke('weave:fs:move', paths, destDir),
    copy: (paths, destDir) => ipcRenderer.invoke('weave:fs:copy', paths, destDir),
    trash: (paths) => ipcRenderer.invoke('weave:fs:trash', paths),
    undo: () => ipcRenderer.invoke('weave:fs:undo'),
    undoDepth: () => ipcRenderer.invoke('weave:fs:undoDepth'),
  },

  /** Recursive search: hits stream in, the walk is cancellable. */
  search: {
    start: (request) => ipcRenderer.invoke('weave:fs:search', request),
    cancel: (id) => ipcRenderer.invoke('weave:fs:searchCancel', id),
    onHit: (handler) => {
      const listener = (_event, payload) => handler(payload)
      ipcRenderer.on('weave:fs:searchHit', listener)
      return () => ipcRenderer.removeListener('weave:fs:searchHit', listener)
    },
    onDone: (handler) => {
      const listener = (_event, payload) => handler(payload)
      ipcRenderer.on('weave:fs:searchDone', listener)
      return () => ipcRenderer.removeListener('weave:fs:searchDone', listener)
    },
  },

  /**
   * 耐久任务：建索引、批量重命名、大文件复制的进度与结果。
   *
   * list 是只读快照（新的在前）；cancel 只设置取消标记，由执行方在安全点停下 ——
   * 渲染层没有权限、也不应该强杀一个正在写盘的操作。
   */
  jobs: {
    list: (limit) => ipcRenderer.invoke('weave:jobs:list', limit),
    cancel: (id) => ipcRenderer.invoke('weave:jobs:cancel', id),
  },

  /**
   * 内容标识与重复检测：只读。
   *
   * 哈希是 SHA-256（Node 内置，不引第三方依赖）；所有路径在主进程过 allowlist。
   */
  hash: {
    file: (path) => ipcRenderer.invoke('weave:hash:file', path),
    duplicates: (request) => ipcRenderer.invoke('weave:hash:duplicates', request),
  },

  /**
   * 本地摄入：把一个文件夹扫进自带的知识库（事件日志 + 投影），并开关轮询。
   * 轮询刻意不用 fs.watch：网络盘与 OneDrive 的 watcher 会漏事件或静默失效。
   */
  index: {
    build: (path) => ipcRenderer.invoke('weave:index:build', { path }),
    status: (path) => ipcRenderer.invoke('weave:index:status', { path }),
    search: (path, query, limit) => ipcRenderer.invoke('weave:index:search', { path, query, limit }),
  },

  /* 全局快速搜索：开始菜单应用 + 已建索引的文件。
   * launchQuickApp 只允许启动开始菜单里的快捷方式（主进程会校验）。 */
  quick: {
    search: (request) => ipcRenderer.invoke('weave:quick:search', request),
    launch: (command) => ipcRenderer.invoke('weave:quick:launch', command),
  },

  ingest: {
    scan: (request) => ipcRenderer.invoke('weave:ingest:scan', request),
    watch: (request) => ipcRenderer.invoke('weave:ingest:watch', request),
    watchState: (request) => ipcRenderer.invoke('weave:ingest:watchState', request),
  },

  /**
   * Git 状态：文件夹 → 分支 + 每个文件的改动状态（M/A/D/?/冲突）。
   *
   * 只读。主进程先过 allowlist 再跑 git；不是仓库 / 找不到 git 也会结构化返回，
   * 界面据此如实说明（显示「不是 Git 仓库」），而不是显示成「没有改动」。
   */
  git: {
    status: (folder) => ipcRenderer.invoke('weave:git:status', folder),
  },

  /**
   * 目录对比与文本差异：只读。两个通道都在主进程先过 allowlist，再由
   * compare.cjs 做递归/状态判定/行级 LCS。渲染层拿到的永远是值，不是异常。
   */
  compare: {
    dirs: (request) => ipcRenderer.invoke('weave:fs:compareDirs', request),
    diff: (request) => ipcRenderer.invoke('weave:fs:diffText', request),
  },

  /**
   * Driver for the pages shown in web panes. The agent acts on the same guest
   * the user is looking at, which is the whole point of the fusion.
   */
  browser: {
    registerPane: (paneId, guestId) => ipcRenderer.invoke('weave:browser:registerPane', paneId, guestId),
    unregisterPane: (paneId) => ipcRenderer.invoke('weave:browser:unregisterPane', paneId),
    evaluate: (paneId, expression) => ipcRenderer.invoke('weave:browser:eval', paneId, expression),
    navigate: (paneId, url) => ipcRenderer.invoke('weave:browser:navigate', paneId, url),
    state: (paneId) => ipcRenderer.invoke('weave:browser:state', paneId),
    listPanes: () => ipcRenderer.invoke('weave:browser:listPanes'),
    snapshot: (paneId) => ipcRenderer.invoke('weave:browser:snapshot', paneId),
    click: (paneId, index) => ipcRenderer.invoke('weave:browser:click', paneId, index),
    type: (paneId, index, text) => ipcRenderer.invoke('weave:browser:type', paneId, index, text),
    extract: (paneId, spec) => ipcRenderer.invoke('weave:browser:extract', paneId, spec),
    table: (paneId, selector) => ipcRenderer.invoke('weave:browser:table', paneId, selector),
    capture: (paneId, format) => ipcRenderer.invoke('weave:browser:capture', paneId, format),
    saveCapture: (request) => ipcRenderer.invoke('weave:fs:saveCapture', request),
    outputRoot: () => ipcRenderer.invoke('weave:fs:outputRoot'),
    challenge: (paneId) => ipcRenderer.invoke('weave:browser:challenge', paneId),
    fill: (paneId, fields) => ipcRenderer.invoke('weave:browser:fill', paneId, fields),
    submit: (paneId, target) => ipcRenderer.invoke('weave:browser:submit', paneId, target),
  },

  /** Domain allow/deny and rate limiting for agent-driven navigation. */
  policy: {
    get: () => ipcRenderer.invoke('weave:policy:get'),
    set: (next) => ipcRenderer.invoke('weave:policy:set', next),
    check: (url) => ipcRenderer.invoke('weave:policy:check', url),
  },

  /**
   * 撤销与活动审计。
   *
   * undo 是不可逆记录的读写通道：记录里有绝对路径，所以主进程还会再过一遍
   * allowlist；audit 只读，给活动面板展示"AI 到底做了什么"。
   */
  undo: {
    record: (folder, entry) => ipcRenderer.invoke('weave:undo:record', folder, entry),
    list: (folder, limit) => ipcRenderer.invoke('weave:undo:list', folder, limit),
    undo: (folder, id) => ipcRenderer.invoke('weave:undo:undo', folder, id),
  },

  audit: {
    recent: (limit) => ipcRenderer.invoke('weave:audit:recent', limit),
  },

  /** MCP activity and the snippet any client needs to connect. */
  /** AI 客户端检测与一键接入。 */
  ai: {
    list: () => ipcRenderer.invoke('weave:ai:list'),
    install: (id) => ipcRenderer.invoke('weave:ai:install', id),
    uninstall: (id) => ipcRenderer.invoke('weave:ai:uninstall', id),
    installFromUrl: (url) => ipcRenderer.invoke('weave:ai:installFromUrl', url),
  },

  mcp: {
    activity: () => ipcRenderer.invoke('weave:mcp:activity'),
    config: () => ipcRenderer.invoke('weave:mcp:config'),
    onActivity: (handler) => {
      const listener = (_event, record) => handler(record)
      ipcRenderer.on('weave:mcp:activity', listener)
      return () => ipcRenderer.removeListener('weave:mcp:activity', listener)
    },
  },

  /** App version and update check (read-only; never installs). */
  appInfo: {
    version: () => ipcRenderer.invoke('weave:app:version'),
    checkUpdate: () => ipcRenderer.invoke('weave:app:checkUpdate'),
    setUpdateToken: (token) => ipcRenderer.invoke('weave:app:setUpdateToken', token),
    hasUpdateToken: () => ipcRenderer.invoke('weave:app:hasUpdateToken'),
    openExternal: (url) => ipcRenderer.invoke('weave:app:openExternal', url),
  },

  /** Plugin discovery and lifecycle. */
  plugins: {
    list: () => ipcRenderer.invoke('weave:plugins:list'),
    setEnabled: (id, enabled) => ipcRenderer.invoke('weave:plugins:setEnabled', id, enabled),
    reload: () => ipcRenderer.invoke('weave:plugins:reload'),
    root: () => ipcRenderer.invoke('weave:plugins:root'),
  },
})
