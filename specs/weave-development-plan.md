# Weave 开发计划与 Checklist

> 版本 v1.0 · 2026-12-05
> 关联：[产品形态](weave-v0.3-pulse-based-design.md) · [原型规格](weave-prototype-spec.md) · [原型代码](../weave/)

---

## 1. 项目现状

| 项 | 状态 |
|---|---|
| 产品形态规划 | ✅ 完成（v0.3） |
| 产品原型 | ✅ 完成（v0.1.0，35 项自动验收） |
| 技术栈验证 | 🟡 部分（Playwright/Cloudflare/npm 已验证；Electron/MCP 未验证） |
| 版本控制 | 🔴 **缺失**（本机无 git，项目未纳管） |
| 自动化验收 | ✅ 有（`tools/verify.mjs`，35 项） |
| 开发计划 | ✅ 本文档 |

### 1.1 已验证的技术事实（可直接依赖）

| 事实 | 证据 |
|---|---|
| `playwright-core` 可驱动系统 Chrome 155 | `tmp/pwtest/probe.js` 实测 |
| 无需下载浏览器二进制 | `executablePath` 指向系统 Chrome |
| stealth 补丁**打不穿** Cloudflare | 三组对比实测 |
| 持久化 profile + `cf_clearance` 复用**有效** | 三阶段实测 |
| 直解 npm tarball 可装依赖 | 无 npm/pnpm CLI 环境 |
| DSH 有 `mcpManager`，支持 stdio MCP | `cordis_inspect_query` |
| DSH 的 `browserUse` 是空的官方 provider 槽 | `cordis_inspect_query` |

### 1.2 待验证的高风险假设

| 假设 | 影响 | 验证阶段 |
|---|---|---|
| ~~Electron `<webview>` 可被 Playwright 附加~~ | ~~决定网站窗格与采集器能否合体~~ | ✅ **P0.1 已验证：可合体** |
| DSH 可作为 MCP Server 被外部连接 | 决定助手面板能否自绘 | **P0.2** |
| `<webview>` 登录态可导出给 Playwright | 决定能否共用登录 | P0.4（P0.1 后已简化：同一浏览器，无需导出） |

---

## 2. 里程碑

| 里程碑 | 内容 | 验收标志 | 预估 |
|---|---|---|---|
| **M0** 原型 | 形态验证 | 35 项自动验收通过 | ✅ 已完成 |
| **M1** 地基 | 版本控制 + Electron 外壳 + 真实文件系统 | 能在 Electron 里浏览真实磁盘 | ✅ **已达成**（P1.1–P1.7 全部完成，Electron 36/36 + 原型 35/35） | 2 周 |
| **M2** 浏览器 | webview 窗格 + 采集引擎 + 反爬 | 能抓取一个 Cloudflare 站点并存成文件 | ✅ **已达成**（P2.1–P2.8 全部完成，Electron 70/70 + 原型 35/35） | 2 周 |
| **M3** 大脑 | DSH 双向集成 | Agent 能在界面上驱动浏览器并落盘 | ✅ **已达成（架构改为厂商中立）**：P3.1–P3.6 完成，Electron 78/78 + MCP 13/13 + 原型 35/35 | 1.5 周 |
| **M4** 闭环 | 爬取 → 落盘 → 清洗 → 回写 | 端到端双向链路可演示 | ✅ **已达成**（P4.1–P4.5 完成，MCP 19/19 + Electron 83/83 + 原型 35/35） | 1 周 |
| **M5** 插件 | 能力插件 + 面板插件 | 能装一个第三方插件 | ✅ **已达成**（P5.1–P5.5，Electron 97/97 + MCP 21/21） | 1 周 |
| **M6** 发布 | 打磨 + 打包 + 文档 | 可安装的构建产物 | ✅ **已达成**（P6.1–P6.7，打包版 13/13，冷启动 0.5s） | 1.5 周 |

**总计约 9 周**（单人全职估算；并行可压缩）。

---

## 3. 分阶段 Checklist

> 勾选规则：**只有通过该任务的验收标准才能打勾**。验收标准写在任务后的括号里。
> 每个任务同时登记到团队任务板，看板是执行视图，本文档是计划视图。

### P0 — 技术验证与地基（阻塞后续一切）

- [x] **P0.1** Electron `<webview>` 能否被 Playwright 附加 ✅ 2026-12-05 **结论：可行**
  - 环境：Electron 45.6.1（内置 Chrome 156.0.8078.129）+ `webviewTag: true` + `--remote-debugging-port`
  - **关键结论：网站窗格与采集器可以是同一个浏览器**（走"同源方案"，不走 storageState 兜底）
  - 证据：
    - CDP 目标清单里 guest 是独立 target：`webview  https://example.com/`
    - 从中读取 `document.title` → `Example Domain`
    - `Page.navigate` 到 example.org 后读回 `Example Domain|https://example.org/` ✅
  - **重要限制**：Playwright 的 `connectOverCDP` **不**把 webview guest 暴露成 Page（只列出宿主窗口）。
    因此 guest 必须走**原生 CDP 会话**驱动，Playwright 的高层 Locator/自动等待用不上，
    这也意味着 `read_page` 语义快照要自己实现（本来就是自研）。
  - **环境陷阱**：本 DSH 会话导出 `ELECTRON_RUN_AS_NODE=1`，会让 electron.exe 退化成普通 Node、
    `require('electron')` 解析到 npm 包而报错。启动 Electron 时必须 `delete env.ELECTRON_RUN_AS_NODE`。
  - 复用物：`weave/tools/spike-webview/`（main.cjs + index.html + probe.mjs）、`tools/install-electron.mjs`
- [x] **P0.2** DSH 能否作为 MCP Server 被外部连接 ✅ 2026-12-05 **结论：不能**
  - **服务目录层面**：全量 `Service.listService` 中只有 `mcpManager`，且其契约是
    `register(name, entry)` —— **把外部 server 接入自己**，即纯 client 侧。没有任何 MCP *server* 服务。
  - **HTTP 层面实测**（`weave/tools/spike-p02/probe-dsh-http.mjs`）：
    | 路径 | 结果 |
    |---|---|
    | `/` | `401 dsh web authentication required` |
    | `/api` | `401 unauthorized` |
    | `/mcp` | **`404`** |
    | `/sse` | **`404`** |
    | `/messages` | **`404`** |
  - **DSH 实际暴露的是**：自有认证 HTTP/WS RPC（`connection.rpc`/`fetch`）+ `typertGateway.invoke/stream`
    + Web GUI（`webApp.getAdvertisedUrl()`），全部走 `connection.authenticatedUrl()` 签发的带令牌 URL。
  - **对 P3.1 的影响（助手面板）**：改用**方案 A —— 用 `<webview>` 内嵌 DSH 的 Web GUI**。
    - 集成方式：Weave **自己拉起** `dsh web` 子进程，从 stdout 捕获那行带令牌的 URL，加载进 webview。
    - 收益：会话/工具/权限/预设/插件全部免费获得，零协议实现。
    - 备选（成本高，不推荐）：实现 typert 线协议自绘 —— 与 DSH 版本强耦合，每次升级都可能坏。
  - **反向方向不受影响**：P0.3（DSH 连 Weave 的 MCP server）走的是 DSH 的 client 能力，`mcpManager` 支持
    `transport: stdio`，这条路是通的 —— 所以"AI 调用 Weave 能力"能实现，只是"Weave 驱动 DSH 会话"要走内嵌 GUI。
- [x] **P0.3** DSH 能连接 Weave 的 MCP Server ✅ 2026-12-05 **结论：可行，已端到端打通**
  - **实现**：`weave/tools/spike-mcp/`
    - `server.mjs` —— 零依赖 stdio MCP 服务器（newline-delimited JSON-RPC 2.0），
      暴露 4 个**真读写文件系统**的工具，不是 echo 占位
    - `self-test.mjs` —— 独立协议自测，**9/9 通过**
    - `make-bundle.mjs` → `bundle/` —— 配置型 DSH bundle，插入 `@deepseek-ai/dsh-mcp-client`
    - bundle 含 8 种语言 locale + icon + docs/DETAIL.md
  - **安装结果**：`plugin_manager install_bundle` → `application: applied`，`warnings: []`
  - **注册的工具名**：`mcp__weave__weave_ping` / `weave_list_dir` / `weave_read_file` / `weave_get_context`
  - **端到端证据（真实调用，非模拟）**：
    - `mcp__weave__weave_ping` → `{"pong":true,"pid":17424,"cwd":"...\\.dsh\\profiles\\desktop"}`
    - `mcp__weave__weave_list_dir(D:\work\ai-native-f)` → 返回 8 个真实条目（含 `.git`/`weave`/`specs`）
  - **结论**："AI 调用 Weave 能力"这条路完全打通。产品化时把 `server.mjs` 换进 Weave 主进程、
    工具面扩到文件域/浏览器域/动作表即可。
  - **移除方式**（如需清理）：
    ```powershell
    # 在 DSH 的 插件 页面禁用 @local/weave-spike-mcp，或
    # 删除 profile 里对应行后重装
    ```
  - 注意：这是**验证用 spike**，路径指向 `D:\work\ai-native-f`。若项目移动需同步 `cordis.patch.yml`。
- [x] **P0.4** 登录态持久化 ✅ 2026-12-05 **结论：可行（问题已被 P0.1 改写）**
  - **原问题已失效**：P0.1 证明 webview guest 与采集器是**同一个浏览器**，不需要"导出 cookie 给 Playwright"。
  - **真正需要验证的是**：会话能否**跨应用重启持久化** —— 这是 Cloudflare clearance 复用的底层机制（P2.4 依赖它）。
  - **实现**：`weave/tools/spike-session/`（main.cjs + probe.mjs）
    - 两次独立启动，同一 `userData` 目录，分区 `persist:weave`
    - launch 1 写入 cookie → 进程退出 → launch 2 读取
  - **结果：4/4 通过**
    | 检查 | 结果 |
    |---|---|
    | launch 1 写入 cookie | ✅ `{"count":1,"names":["weave_probe"]}` |
    | **跨重启持久化** | ✅ `probeValue=persisted_ok` |
    | webview guest 共享同一分区 | ✅ `cookieCount=1` |
    | userData 目录生效 | ✅ 指到我们指定的目录 |
  - **对 P2.4 的意义**：`persist:weave` 分区 + 固定 `userData` 就能让 clearance 跨运行存活，
    不需要任何 cookie 导出/转换代码。产品里只需保证 userData 目录稳定（写在配置里）。
- [x] **P0.5** 版本控制落地（**硬阻塞**）✅ 2026-12-05 **完成**
  - 本机无 git → 下载便携版 MinGit 2.56.1 到 `.tools/mingit/`（GitHub CDN 不可达，走 npmmirror 镜像）
  - **项目根：`D:\work\ai-native-f`**（C 盘仅剩 31.7 GB，已从 C 盘迁出）
  - 白名单式 `.gitignore`：纳入 `weave/` + `specs/weave-*.md` + 根 README；排除 `node_modules`/`dist`/`.tools`/`shots`
  - 提交身份 `oleenwang <oleen.wang@gmail.com>`
  - **远端已建并推送**：https://github.com/oleenwang/ai-native-f（private · `main` · 7 提交 · 62 文件）
  - Token 只走环境变量与一次性 `http.extraHeader`，`.git/config` 中无残留（已验证）
- [x] **P0.6** 自动化验收基线 ✅ 2026-12-05
  - `tools/check.mjs` 一条命令：构建 → 起临时服务 → 跑 verify → 关服务 → 返回退出码
  - 验收：成功退出 0；**已做负向验证**——把 `newTab()` 改成空操作后，构建通过、`F1b` 两项 FAIL、退出 1
  - 依赖拆分：`tools/static-server.mjs`（可复用）、`serve.mjs`、`check.mjs`

### P1 — Electron 外壳与真实文件系统（M1）

- [x] **P1.1** Electron 三进程骨架 ✅ 2026-12-05 **完成**
  - `weave/electron/main.cjs` —— 主进程：窗口生命周期、外链交系统浏览器、`WEAVE_DEV` 分支
  - `weave/electron/preload.cjs` —— **最小** contextBridge 面（只暴露 `runtime` 元信息，
    不给 `ipcRenderer`、不给任意路径）
  - 安全基线：`contextIsolation: true` / `nodeIntegration: false` / `sandbox: true` / `webviewTag: true`
  - `weave/tools/run-electron.mjs` —— 启动器，**剥掉继承来的 `ELECTRON_RUN_AS_NODE`**
  - 前置修复：`vite.config.ts` 设 `base: './'` —— 默认的绝对 base 在 `file://` 下加载会 404
  - **验收：`node tools/verify-electron.mjs` → 9/9 通过**
    | 检查 | 结果 |
    |---|---|
    | Electron 窗口加载构建产物 | ✅ `dist/index.html` |
    | renderer 无法 `require()` | ✅ |
    | renderer 无法访问 `process` | ✅ |
    | preload 桥存在且标记 runtime | ✅ `electron=45.6.1` |
    | 导航树 / 文件窗格 / 助手面板渲染 | ✅ 4 条目 |
    | **F2：`.url` 在 Electron 内就地开网站** | ✅ `panes 1->1, web 1` |
  - 已知限制：验收时窗口必须**可见**（`WEAVE_SHOW=1`）—— 隐藏窗口不产生合成帧，CDP 截图会挂起。
- [x] **P1.2** 安全基线加固 ✅ 2026-12-05 **完成**
  - `weave/electron/security.cjs` —— 五层独立防线（一层破了不连带）：
    1. **CSP** 写在文档里（不是响应头）—— Electron 走 `file://` 时没有响应头可加
    2. **权限处理器**：默认拒绝 camera/mic/geolocation/notification，只放行剪贴板读写
    3. **导航守卫**：shell 永不离开自己的文档；外部 https 交给系统浏览器
    4. **窗口守卫**：`window.open` 一律拒绝
    5. **webview 加固**：剥离页面自带的 preload，强制 `nodeIntegration:false` /
       `contextIsolation:true` / `sandbox:true`，且只允许 `http(s)` src
  - **验收：15/15**，新增 3 项
    | 检查 | 结果 |
    |---|---|
    | 文档内 CSP 存在且含 `default-src 'self'` / `object-src 'none'` | ✅ |
    | `window.open` 被拒绝（窗口数不变） | ✅ `0 -> 0` |
    | **顶层导航离开被拦截** | ✅ URL 未变 |
  - 踩坑：导航守卫测试会让页面处于"导航未完成"状态并阻塞后续 Playwright 操作，
    必须放在用例最后执行。
- [x] **P1.3** 接入真实文件系统 ✅ 2026-12-05 **完成**
  - `weave/electron/fs-service.cjs` —— 主进程文件服务，三条铁律：
    1. 每个路径 resolve 后必须落在 **allowlist 根目录**内（家目录 + C/D/E/F 盘）
    2. 只列普通文件与目录；**符号链接不跟随**（显示为 other）
    3. 错误以值返回而非抛异常 —— 读失败应渲染"无法读取"，不能让渲染进程崩
  - `main.cjs` 注册四个 IPC 通道：`weave:fs:roots` / `list` / `stat` / `read`
  - `preload.cjs` 暴露 `window.weave.fs`（窄动词，不给 `ipcRenderer` 逃生口）
  - `src/core/fs-bridge.ts` —— **双运行时统一异步 API**：Electron 走 IPC，浏览器回落 mock
  - `FilePane` / `DetailBar` / `StatusBar` / `NavTree` 全部改为异步加载
  - **`.url` 快捷方式在主进程解析**（`parseShortcutUrl` 支持 Internet Shortcut 与 webloc 两种格式），
    列表时顺带补 `url` 字段，UI 可直接就地打开并显示"网页"徽章
  - **验收：`node tools/verify-electron.mjs` → 12/12**
    | 检查 | 结果 |
    |---|---|
    | 窗格打开**真实目录**而非 mock | ✅ `C:\Users\oleen` |
    | IPC 列出真实目录 | ✅ 48 条目 |
    | **allowlist 外的路径被拒** | ✅ `路径不在允许浏览的根目录内` |
    | 真实 `.url` 文件就地开网站 | ✅ `panes 1->1, web 1` |
  - **回归**：浏览器原型仍 35/35（mock 路径未破坏）
  - 已知限制：真实文件**写入**（新建/移动/删除）留到 P1.4；当前这些操作在 Electron 下给出明确提示。
- [x] **P1.4** 文件操作：新建 / 重命名 / 移动 / 复制 / 回收站删除 ✅ 2026-12-05 **完成**
  - `fs-service.cjs` 新增六个写操作，全部经 allowlist 复核：
    `createFolder` / `renameEntry` / `moveEntries` / `copyEntries` / `trashEntries` / `undoLast`
  - **撤销栈在主进程**，深 50，每步记录反向操作：
    - 新建 → 删掉那个空目录
    - 重命名 → 改回原名
    - 移动/复制 → 逐个搬回/删掉副本
  - **回收站是例外，且刻意不进撤销栈**：文件归操作系统回收站所有，
    Electron 没有"从回收站还原"的 API。所以 `trashEntries` 返回明确文案
    「已移到回收站（N 项），可从回收站还原」，而不是假装可撤销 —— 不撒谎比功能齐更重要。
  - 新增动作 `edit.undo`（Ctrl+Z），走同一张动作表，命令面板也能搜到
  - `RenameDialog` 的"应用"改为**真的批量 rename**，逐项失败会汇总报告
  - **验收：21/21**，新增 6 项
    | 检查 | 结果 |
    |---|---|
    | 新建文件夹 | ✅ 落盘并在列表出现 |
    | 重命名 | ✅ |
    | **撤销重命名** | ✅ 名字改回 |
    | **撤销新建** | ✅ 目录被移除 |
    | allowlist 外写入被拒 | ✅ |
  - **回归**：浏览器原型 35/35（写操作在浏览器下明确返回"不支持"，不假装成功）
- [x] **P1.5** 布局持久化 ✅ 2026-12-05 **完成**
  - **渲染进程状态** → `localStorage['weave.state.v1']`，带版本号与**逐字段校验**：
    存的是旧版本或被手工改坏时整体丢弃，不做"半应用"（`src/state/persist.ts`）
  - 持久化范围：标签页与各自窗格布局、活动标签、助手停靠/高度/显隐、主题、书签、工作区
  - **刻意不持久化**：会话消息、工具调用、当前选择、滚动位置 —— 那是运行态不是偏好；也不存任何密钥
  - 写入 **250ms 防抖**：拖分隔条或连按快捷键不会每帧写 localStorage
  - **窗口尺寸/位置** → `userData/window-state.json`，主进程在 resize/move 时 400ms 防抖写入，
    启动时恢复（含最大化状态），几何非法则回退默认值
  - **验收：26/26**，新增 4 项
    | 检查 | 结果 |
    |---|---|
    | 布局写入存储 | ✅ `tabs=2 dock=left theme=light` |
    | 主题跨 reload 存活 | ✅ |
    | 标签数跨 reload 存活 | ✅ 2 tabs |
    | 窗口几何被持久化 | ✅ `1100x760` |
  - **回归**：浏览器原型 35/35
- [x] **P1.6** 大目录性能（虚拟滚动）✅ 2026-12-05 **完成**
  - `FilePane` 加窗口化渲染：目录超过 200 条时只渲染可视窗口 + 8 行 overscan，
    外层撑一个等于总行高的占位层，滚动条仍反映真实条目数
  - 行高常量与 CSS `--wg-row-h` 对齐；200 条以下走原路径（少一层机制，
    且现有端到端用例依赖"所有行都在 DOM 里"）
  - 切换目录时重置滚动偏移，避免用旧偏移窗口错误的行
  - **同时修掉一个真实性能瓶颈**：`listDirectory` 原本对每个条目**串行 `lstat`**，
    1 万条要十几秒。改为**有界并发（64）批量 stat**，降到 <1s。
    这是虚拟滚动之外必须修的部分 —— 渲染再快，列表本身加载慢也没用。
  - **验收：36/36**，新增 5 项（含 1 项指标）
    | 检查 | 结果 |
    |---|---|
    | 1 万条目录只渲染窗口 | ✅ **30 行 / 10000 条** |
    | 占位层反映完整高度 | ✅ `260000px` |
    | 滚动移动渲染窗口 | ✅ `scrollTop=10800`：`file-00388` → 复位后 `file-00000` |
    | 滚动帧率 | ✅ **65 fps**（平均帧 15.45ms，门槛 50） |
    | 1 万条列表加载完成 | ✅ |
  - **回归**：浏览器原型 35/35
  - ⚠️ 测试自身踩坑：把 `scrollTop` 在**重置之后**才读，导致误判"滚动无效"。
    断言必须读操作后的即时值，不是回滚后的值。
- [x] **P1.7** 真实文件预览接入 ✅ 2026-12-05 **完成**
  - `FilePreview` 新增 `path` 属性：Electron 下从磁盘读内容，浏览器下继续用 mock，
    **同一套渲染器复用**（Markdown/CSV/JSON/代码/图片/`.url`）
  - 按扩展名分派内容类型；图片走新增的 `fs:readBinary` 通道，主进程返回 base64，
    渲染层拼成 data URL —— 不走 `file://`（CSP 的 `img-src` 没放开 file:）
  - 文件过大有上限（文本 16MB / 图片 12MB），未知二进制给出明确"不预览"状态
  - 详情栏与悬停卡片都传 `path`
  - **验收：30/30**，新增 3 项
    | 检查 | 结果 |
    |---|---|
    | Markdown 预览渲染**真实磁盘内容** | ✅ 标题读出「真实文件预览」 |
    | 图片预览从磁盘取字节 | ✅ `data:image/png;base64,...` |
    | 未知二进制给出明确非预览态 | ✅ |
  - **回归**：浏览器原型 35/35
  - ⚠️ **过程事故（已修复并记录）**：PowerShell 5.1 的 `Get-Content -Raw` 按系统 GBK 解码 UTF-8，
    把 `content.ts` / `FilePreview.tsx` 里的中文写成了乱码。已从 HEAD 恢复并用编辑工具重做。
    **教训：含中文的文件一律用编辑工具，不用 PowerShell 读写。**

### P2 — 浏览器窗格与采集引擎（M2）

- [x] **P2.1** `<webview>` 窗格替换 iframe ✅ 2026-12-05 **完成**
  - Electron 下网站窗格是**真 `<webview>`**（独立文档、独立 Chromium 历史、`persist:weave` 分区）；
    浏览器下仍走 `<iframe>`，原型独立可跑
  - 由于这套配置里 JSX 无法直接渲染该标签，元素改为**命令式创建**并挂进宿主 div
  - `src/core/webview-bridge.ts`：按 paneId 注册元素，暴露 back/forward/reload/loadURL
  - 安全侧沿用 P1.2 的 `will-attach-webview`：剥离页面自带 preload、强制 sandbox、只允许 http(s)
  - 验收：`iframe=0`、`partition=persist:weave`、加载到 `https://example.com/`
- [x] **P2.2** 地址栏对接 webview 导航事件 ✅ 2026-12-05 **完成**
  - 监听 `did-navigate` / `did-navigate-in-page` / `page-title-updated` / `did-fail-load`
  - 新增 `store.syncWebLocation(paneId, url, title)`：**只同步显示，不压历史** ——
    真正的历史由 webview 自己拥有，store 只做镜像
  - 后退/前进优先委托 webview（它有真实浏览器历史），失败才回落到 store 的目录栈
  - 加载失败给出明确原因与"重试"按钮，而不是静默空白
  - 验收：页面内导航后地址栏/面包屑跟着变；后退能回到上一页
  - 踩坑：`loadURL` 的 promise 在上一次导航未完成时以 `ERR_ABORTED` 拒绝，
    这是正常现象（被新导航取代），必须 catch 掉，否则冒泡成未处理异常
- [x] **P2.3** 浏览器驱动层 ✅ 2026-12-05 **完成（定义已修正）**
  - 原定义"Playwright 持久化 Chrome profile"**在 P0.1 之后失效**：既然 webview guest 就是被驱动的浏览器，
    再起一个独立的 Playwright Chrome 会让"用户看到的"和"Agent 操作的"重新分裂。
  - 新实现：`weave/electron/browser-driver.cjs`
    - `web-contents-created` 里按 `getType() === 'webview'` 捕获 guest，登记 `webContents`
    - 渲染层在 `dom-ready` 时用 `getWebContentsId()` 把 paneId 与 guest 关联（IPC 注册）
    - 原语：`evaluate` / `navigate` / `state` / `listPanes`
    - 用 `webContents.executeJavaScript` 与 `loadURL`，比自建 CDP 会话简单，且是同进程受控调用
    - 未知 pane 明确拒绝，不猜
  - **持久化由 `persist:weave` 分区负责**（P0.4 已验证跨重启存活），不需要额外的 profile 管理
  - **验收：46/46**，新增 4 项
    | 检查 | 结果 |
    |---|---|
    | 网页窗格已注册到驱动 | ✅ |
    | **驱动能在用户可见页面里求值** | ✅ 读回 `document.title` |
    | 驱动能报告页面状态 | ✅ |
    | 驱动能驱动可见页面导航 | ✅ |
  - **回归**：浏览器原型 35/35
- [x] **P2.4** Cloudflare clearance 复用 + 人工接管 ✅ 2026-12-05 **完成（按诚实边界实现）**
  - **不做的事**：不假装能自动破解挑战。P0.1 时期的实测已确认指纹补丁打不穿 Cloudflare ——
    clearance 由风险引擎在真实浏览器通过后签发。所以本项只做两件真能做的事：
    1. **识别**挑战页（`weave/electron/page-challenge.cjs`）：Cloudflare 的 managed challenge /
       "Just a moment" / `cf-browser-verification` / `cf_chl_opt` / Turnstile，另覆盖 reCAPTCHA、
       hCaptcha 与登录墙
    2. **交还给人**：检测到就给一句可执行的提示（"页面需要人工完成验证，完成后同一窗格即可继续"），
       而不是把挑战页当数据喂给 Agent 解析
  - **clearance 复用靠机制而非代码**：窗格在 `persist:weave` 分区里，用户完成挑战后 cookie 落在这个分区，
    Agent 用的是**同一个窗格**，所以后续访问自动带 clearance（P0.4 已验证分区跨重启存活）
  - **验收：70/70**，新增 4 项
    | 检查 | 结果 |
    |---|---|
    | 挑战页被识别 | ✅ `kind=cloudflare title="Just a moment..."` |
    | 给出人工处理提示 | ✅ |
    | 正常页面不被误报 | ✅ |
    | **站点 cookie 在窗格分区里持久** | ✅ `weave_persist=kept` |
- [x] **P2.5** 语义快照 `read_page` ✅ 2026-12-05 **完成**
  - `weave/electron/page-snapshot.cjs` —— 在 guest 页面里跑的抽取脚本，产出**紧凑、可寻址**的视图：
    - `url` / `title` / `headings` / `text`（截断到 3000 字符）
    - `elements`：可见的可交互元素，每个带短序号、标签、文本、类型、href/name/placeholder
    - 上限 120 个元素，超出标记 `truncated`
  - **关键设计：给真实 DOM 打 `data-weave-idx` 标记**。
    模型看到的序号与下一条命令命中的节点是**同一个**；页面若重渲染导致标记丢失，
    命令会**显式失败**（"元素已失效，请重新读取页面"），而不是点到位置上的别的元素。
  - 可见性判定：`getBoundingClientRect` 宽高 > 0 且非 `visibility:hidden` / `display:none` / `opacity:0`
  - 同时提供 `click(index)` 与 `type(index, text)`，都按序号寻址
  - **实测：example.com 的整页快照只有 1106 字节**（1 个可交互元素、911 字符正文），
    原始 DOM 是几十 KB 量级 —— 这正是避免上下文爆炸的关键
  - **验收：52/52**，新增 6 项
    | 检查 | 结果 |
    |---|---|
    | 快照报告页面身份 | ✅ `Example Domain @ https://example.com/` |
    | 快照携带可见正文 | ✅ 911 字符 |
    | 快照捕获页面结构 | ✅ `headings=0 elements=1` |
    | 快照索引可交互元素 | ✅ 1 个 |
    | **快照足够紧凑** | ✅ 1106 bytes |
    | **按序号点击命中被打标的节点** | ✅ `#0 <a> "Learn more"` |
  - 修正了一处过强断言：原以为每个页面都有 `h1`，实测 example.com 本身**不提供** h1/h2/h3，
    改为"headings 或可交互元素至少捕获其一"
  - **回归**：浏览器原型 35/35
- [x] **P2.6** 结构化抽取 `extract` / `to_table` ✅ 2026-12-05 **完成**
  - `weave/electron/page-extract.cjs`，两种形状覆盖多数爬取场景：
    - **`extract(root, fields)`** —— 从重复元素抽记录。`fields` 里每项可指定子选择器与属性，
      `attr: 'text'`（默认）读文本，其余读属性。上限 200 行。
    - **`to_table(selector)`** —— 表格转 headers + rows。未指定选择器时**自动挑行数最多的表**，
      避免命中布局用的空表；有 `thead` 或首行 `th` 时识别为表头。
  - 同时提供 `toCsv` / `toJsonl` 序列化（CSV 正确处理引号与换行）
  - 选择器只在页面内求值，不经过任何外部查询引擎
  - **验收：58/58**，新增 3 项
    | 检查 | 结果 |
    |---|---|
    | 表格抽取读出表头与行 | ✅ `["名称","价格","流量"]` × 3 行 |
    | 单元格值正确 | ✅ `["基础版","29","50GB"]` |
    | 重复元素抽记录 | ✅ `[{"title":"卡片A","price":"11"},{"title":"卡片B","price":"22"}]` |
- [x] **P2.7** 落盘 `save` ✅ 2026-12-05 **完成**
  - `fs-service.saveCapture({ url, name, format, content })`
  - **固定落点**：`<Documents>/Weave/data/<host>/<名字>-<时间戳>.<格式>`
    —— 可预测才让"网页变成我的文件"这件事可用；不撒在用户当前浏览的目录里
  - 文件名做非法字符替换与长度截断；目录按需创建
  - 支持 html / text / csv / jsonl（序列化在前端完成，主进程只负责写）
  - **验收**（含在上面的 58/58）：
    | 检查 | 结果 |
    |---|---|
    | 落盘成功 | ✅ `C:\Users\oleen\Documents\Weave\data\fixture.local\套餐数据-2026-12-05T10-01-39.csv` |
    | 落点在输出根下 | ✅ |
    | 文件内容含抽出的行 | ✅ 5 行 |
  - 验收后已清理临时输出目录
  - **回归**：浏览器原型 35/35
- [x] **P2.8** 域名策略与速率限制 ✅ 2026-12-05 **完成**
  - `weave/electron/domain-policy.cjs`，三道独立闸门：
    1. **协议**：只允许 http(s)
    2. **允许/拒绝**：拒绝优先；允许列表非空时是排他的
    3. **速率**：按域滑动窗口（默认 60 秒 30 次）
  - **loopback 永远放行**（127.0.0.1 / localhost / ::1）—— 本地 fixture 与开发不能被策略挡住
  - 策略在 **`browserDriver.navigate` 里强制执行**，不是只在独立检查里存在
  - 可通过 IPC 读写（`weave:policy:get/set/check`），形状就是将来设置页要编辑的样子
  - **验收**（含在 70/70 里）：
    | 检查 | 结果 |
    |---|---|
    | loopback 放行 | ✅ |
    | 非 http 协议拒绝 | ✅ `bad-scheme` |
    | 拒绝列表拦截 | ✅ |
    | 允许列表排他 | ✅ |
    | **速率超限被拒** | ✅ "60 秒内最多 2 次" |
    | **驱动层真的执行策略** | ✅ `code=denied` |

### P3 — AI 引擎接入（M3）

> **架构前提（2026-12-05 修正）**：助手引擎**必须可替换**。用户可以接 DSH，也可以接
> WorkBuddy、Qoder、Claude Desktop、Cursor 或自建 agent。
>
> 因此 **DSH 不能是架构的中心**，只能是一个可选的 provider。两条腿走路：
>
> | 方向 | 用什么 | 为什么厂商中立 |
> |---|---|---|
> | **Weave → AI**（把能力给 AI） | **MCP Server** | MCP 是行业标准，任何 MCP 客户端都能接 |
> | **AI → Weave**（把助手放进面板） | **可插拔 provider**，首选"嵌入任意 URL" | 不绑定某家产品；填 DSH 的 URL 就是 DSH，填别家的就是别家 |
>
> 也就是说：**Weave 的对外契约是 MCP，不是 DSH**。DSH 只是第一个被验证的客户端。

- [x] **P3.1** Weave MCP Server（**厂商中立的核心**）✅ 2026-12-05 **完成**
  - 三层结构：
    1. `weave/weave-mcp.cjs` —— 独立 stdio MCP 服务器，**任何客户端 spawn 它即可接入**
    2. `weave/electron/mcp-bridge.cjs` —— 应用内**仅回环 + 每次运行随机令牌**的端点，
       描述符写到 `userData/mcp.json`（端口 + 令牌 + pid），退出时删除
    3. `weave/electron/mcp-tools.cjs` —— 工具定义与分发；`__list_tools__` 让转发器从应用取目录，
       **工具面只有一份定义**，不会两边漂移
  - 工具面（全部 `weave_` 前缀，**无任何厂商名**）：
    - 文件域 `weave_list_dir` / `weave_read_file`
    - 浏览器域 `weave_browser_open` / `_snapshot` / `_extract` / `_table` / `_save`
    - 上下文 `weave_get_context`；动作 `weave_run_action`
  - **动作表桥接**：主进程通过渲染层发布的 `window.__weaveRunAction` 执行动作 ——
    AI 调用与用户点击**走同一张表**，不是两套能力
  - **验收：`node tools/verify-mcp.mjs` → 11/11**
    | 检查 | 结果 |
    |---|---|
    | 应用发布 MCP 描述符 | ✅ |
    | 描述符含回环端口与令牌 | ✅ `port=62599` |
    | **无令牌调用被拒** | ✅ `status=401` |
    | MCP initialize / tools 能力 | ✅ |
    | tools/list 返回 9 个工具 | ✅ |
    | **工具面无厂商名** | ✅ 全部 `weave_` 前缀 |
    | 文件域读到真实目录 | ✅ |
    | 上下文返回真实 UI 状态 | ✅ |
    | **`run_action` 走共享动作表** | ✅ `pane.split` 执行成功 |
    | 浏览器域读到可见页面 | ✅ 1176 字符快照 |
  - **接入方式（对任何客户端一致）**：
    ```json
    { "mcpServers": { "weave": { "command": "node",
      "args": ["D:/work/ai-native-f/weave/weave-mcp.cjs"] } } }
    ```
  - 踩坑：`executeJavaScript` 里若返回 Promise，主进程拿到的是未展开的值 ——
    用 `(async () => (expr))()` 包一层，并在工具侧 `await` 提供方
  - **回归**：浏览器原型 35/35、Electron 70/70
- [x] **P3.2** 助手面板可插拔（provider 化）✅ 2026-12-05 **完成**
  - `weave/src/core/assistant-providers.ts` 定义四种 provider，面板只做宿主：
    | provider | 行为 |
    |---|---|
    | `embed` | 内嵌**任意 URL** 的助手 Web 界面（独立 webview + `persist:weave-assistant` 分区） |
    | `external` | 不内嵌，用户用**自己的客户端**经 MCP 驱动；面板显示配置片段与实时活动 |
    | `mock` | 内置演示，不接任何 AI |
    | `null` | 不启用助手，纯文件管理器 + 浏览器 |
  - 设置页可切换 provider、填 URL；配置进持久化（`assistantMode` / `assistantUrl`）
  - **厂商中立的落点**：`external` 模式展示的 MCP 配置对**所有客户端完全相同**，
    没有一行代码提到 DSH
  - **验收**（含在 76/76 里）：
    | 检查 | 结果 |
    |---|---|
    | `null` 显示"助手已关闭" | ✅ |
    | `external` 显示通用 MCP 片段 | ✅ 含 `weave-mcp.cjs` |
    | `external` 报告桥接状态 | ✅ |
    | **`embed` 挂载任意 URL** | ✅ `partition=persist:weave-assistant` |
- [x] **P3.4** 工具调用可视化 ✅ 2026-12-05 **完成**
  - 主进程为每次 MCP 调用记录一条活动：工具名、参数摘要、成败、耗时、结果首行（环形缓冲 50 条）
  - 通过 `weave:mcp:activity` 拉取 + `weave:mcp:activity` 事件推送，面板「活动」页与
    `external` 模式实时展示
  - **这是"工具卡片"的厂商中立版本**：记录的是 MCP 调用本身，不依赖任何客户端的事件格式
  - **验收**：真实 MCP 调用后活动日志出现该记录（`status=200 records=1`）
  - 同时修掉一个真实竞态：桥接原本在渲染层加载完成前就绪，导致早期的
    `weave_get_context` / `weave_run_action` 拿到"界面尚未就绪"。
    改为**等 `did-finish-load` 后再启动桥接**，连跑两次均 11/11
- [x] **P3.3** `run_action` 桥接 ✅ 2026-12-05 **完成**
  - `weave_run_action(action, args)` → 主进程 → `window.__weaveRunAction` → **同一张动作表**
  - AI 与用户点击走完全相同的代码路径：权限检查、确认卡、撤销栈都一致
  - 验收：`pane.split` 经 MCP 执行成功；`file.delete` 触发确认卡（见 P3.6）
- [x] **P3.5** 产物交接 ✅ 2026-12-05 **完成**
  - 新工具 `weave_reveal({ path, select })`：打开文件所在目录并选中它
  - 渲染层发布 `window.__weaveReveal`，主进程经 `runInRenderer` 调用
  - 这是外部 AI 说"这是我产出的文件"的标准动作 —— 文件真的出现在用户的文件窗格里
  - 验收：`weave_reveal` 对真实产出文件返回 `{"ok": true, "path": …}`
- [x] **P3.6** 权限门（Weave 自己的风险分级）✅ 2026-12-05 **完成**
  - 复用已实现的八组权限模型；**不依赖任何厂商的审批机制**
  - 新增 `weave_policy` 工具，让调用方事先知道哪些工具无需询问、哪些要确认
  - **关键验收（在 verify-electron 里做，因为要驱动 UI）**：
    | 检查 | 结果 |
    |---|---|
    | MCP 驱动的风险动作**打开 Weave 确认卡** | ✅ |
    | 用户点「取消」后调用方收到拒绝 | ✅ `{"text":"user denied","isError":true}` |
  - 这条证明的是：**无论 AI 来自哪个客户端，风险动作都卡在 Weave 自己的门里**，
    调用方无法绕过，用户的决定原样传回

### P4 — 融合闭环（M4）

- [x] **P4.1** 抓取管道编排（采集 → 落盘 → 结构化）✅ 2026-12-05 **完成**
  - `weave/electron/capture-pipeline.cjs`：一条规则跑完 **导航 → 抽取 → 序列化 → 落盘 → 审计**
  - 返回结构化结果：`rowCount` / `format` / `path` / `bytes` / `durationMs`
  - **管道自足**：没有网站窗格时，先经动作表 `web.open` 开一个 —— 跑规则不该依赖用户先手动开窗格
  - 验收：`rows=3`、CSV 落盘、内容含表头与行
- [x] **P4.2** 抽取规则文件化 ✅ 2026-12-05 **完成**
  - 规则是 `<Documents>/Weave/rules/<id>.json`，**用户可见、可读、可改、可 diff**
  - 形态：`{ id, name, url, extract: {kind:"table"} | {kind:"records", root, fields}, output: {format, name} }`
  - `weave_rules_save` / `weave_rules_list` / `weave_rules_run`
  - **这是爬虫与 Agent 的真正结合点**：站点改版时改的是 JSON 而不是代码，AI 能读能改，人能 diff
  - 验收：保存成文件、出现在列表、**同一规则重放两次结果一致**
- [x] **P4.3** 回写链路（`fill_form` / `submit`）✅ 2026-12-05 **完成**
  - `weave_fill_form({ fields })`：按选择器或快照序号批量填写，派发 `input`/`change` 事件
  - `weave_submit_form(...)`：**必须经动作表 `web.submit`**，因此走 Weave 的 `submit` 风险组
    （默认关闭 → 每次弹确认卡），AI 无法自行提交
  - 提交实现优先**模拟真实点击**，`requestSubmit` 作为兜底
  - 验收：填 2 个字段 → 确认卡 → 允许 → 站点收到 `plan=专业版&price=99`
- [x] **P4.4** 审计日志 ✅ 2026-12-05 **完成**
  - `weave/electron/audit-log.cjs` → `<Documents>/Weave/audit/audit-YYYY-MM-DD.jsonl`
  - 记录：时间、动作、目标（路径或 URL）、结果（ok/denied/failed）、细节、元数据
  - **只记决策不记载荷**：不存文件内容、不存输入文本 —— 日志若复制它描述的数据，就多了一处泄漏点
  - `weave_audit_recent` 工具供调用方自查
  - 验收：`rules.save` / `capture.run` / `form.fill` / `form.submit` 都出现在日志里
- [x] **P4.5** 双向端到端验收 ✅ 2026-12-05 **完成**
  - 读侧（verify-mcp）：规则 → 导航 → 抽表 → CSV 落盘 → 重放 → 审计
  - 写侧（verify-electron）：填表 → 确认卡 → 提交 → 站点收到值 → 审计
  - **过程中抓到一个真 bug（见下）**

### P4 附：双向验收抓出的真 bug

**P1.2 的导航守卫拦掉了网页窗格里的正常跳转。**

`security.cjs` 在 `web-contents-created` 里给**所有** web contents 都挂了 `will-navigate` 守卫，
用来防止 shell 被导航走。但 webview guest 也是 web contents —— 于是网页里的
**链接跳转、表单提交**都被当成"shell 想离开"，被 `preventDefault` 拦下。

这个 bug 从 P2.1 就存在，但一直没暴露：之前的导航测试都走 `loadURL`（主进程发起，
不触发渲染层的 `will-navigate`），所以只有**真正点击页面内元素**才会撞上。

修复：守卫只作用于**非 guest** 的 web contents。guest 本来就是给用户浏览的，必须能自由导航。

> 这条是"端到端验收"存在意义的最好例证：单点测试全绿，只有把读、写、点击串起来才会露出来。

### P5 — 插件体系（M5）

- [x] **P5.1** 插件清单格式（MCP + 面板声明）✅ 2026-12-05 **完成**
  - `weave/electron/plugin-host.cjs`；插件是 `<userData>/plugins/<id>/plugin.json` 文件夹
  - 清单：`{ id, name, version, description, enabled, mcp?: {command,args,env}, panel?: {title,url} }`
  - 校验：id 合法且与目录名一致、必须有 name/version、`mcp` 与 `panel` 至少其一、
    `mcp.command` 非空、`mcp.args` 是数组、`panel.title/url` 非空
  - 坏插件只被**报告**，不会让应用启动失败
- [x] **P5.2** MCP 能力插件加载与生命周期 ✅ 2026-12-05 **完成**
  - 为每个启用的能力插件 spawn 一个 stdio MCP 客户端，`initialize` → `tools/list`
  - **工具合并进 Weave 自己的 MCP 面**，命名 `weave_plugin_<id>_<tool>`，客户端无需知道有插件
  - 调用代理：`weave_plugin_*` 转发给插件进程
  - **信任边界是进程**：插件崩了不会拖垮 Weave，也拿不到应用内存
  - **不要求用户装 Node**：插件写 `command: "node"` 时，Weave 用自己的 Electron 运行时
    （`ELECTRON_RUN_AS_NODE`）代替 —— 这台机器 PATH 上本来就没有 node
  - 验收：装示例插件后 MCP 客户端列出 `weave_plugin_csv_tools_summarise_csv` 并成功调用
- [x] **P5.3** 声明式面板插件 ✅ 2026-12-05 **完成**
  - 清单里只写 `panel: { title, url }`，**没有一行宿主代码**就能加一个界面
  - 面板在独立 webview + 独立分区（`persist:weave-plugin-panel`）里渲染
  - 安全：`will-attach-webview` 只对**插件目录内**的 `file://` 放行，其余本地文件仍被拦
  - 验收：便签面板在 Weave 内渲染，`src` 指向 `plugins/notes-panel/panel.html`
- [x] **P5.4** 示例插件 ×2 ✅ 2026-12-05 **完成**
  - `weave/examples/plugins/csv-tools/` —— 能力插件：`summarise_csv`（行数、列类型、数值统计）
  - `weave/examples/plugins/notes-panel/` —— 面板插件：一个自包含的便签页
  - 两者都是**可直接复制到插件目录就能用**的完整示例
- [x] **P5.5** 插件安装/启用/卸载 UI ✅ 2026-12-05 **完成**
  - 助手面板新增「插件」页：列出名称/版本/工具数/面板、校验状态与错误
  - 可**启用/停用**（改写清单后重启插件宿主）、可**打开**面板插件
  - IPC：`weave:plugins:list|setEnabled|reload|root`
  - 验收：列表显示两个示例；停用后工具数 `1 -> 0`；面板可打开
  - 踩坑：工具名前缀过滤用了**未规范化**的插件 id（`csv-tools` 带连字符），
    而实际导出名是 `csv_tools` —— 过滤静默匹配不到任何东西。两边必须同样规范化

### P6 — 打磨与发布（M6）

- [x] **P6.1** 启动性能 ✅ 2026-12-05 **完成**
  - 实测冷启动到窗口就绪 **427–589 ms**（门槛 2 秒）
  - 打包版同样在 562 ms 达到窗口就绪
- [x] **P6.2** 内存 ✅ 2026-12-05 **完成**
  - 渲染进程 JS 堆 **约 10 MB**（门槛 300 MB）
  - 作为指标记录，不设硬失败门槛（堆大小随使用变化）
- [x] **P6.3** 无障碍 ✅ 2026-12-05 **完成**
  - 自动化检查：**33 个按钮全部有可访问名称**（`aria-label` 或 `title` 或文本），
    **0 个不可键盘聚焦**
  - 对话框有 `role="dialog"` / `aria-modal`；设置页签有 `role="tab"` 与 `aria-selected`
  - 焦点样式用 `:focus` 描边，不依赖浏览器默认
- [x] **P6.4** 快捷键完整表 + 冲突检测 ✅ 2026-12-05 **完成**
  - `weave/src/core/shortcuts.ts`：快捷键从 `if` 链**改成数据表**，应用按表匹配
  - `findConflicts()` 检测同键多绑；`when: 'not-typing'` 保证输入框里打字不触发
  - 设置页的快捷键表**由同一张表生成**，不是手写文档，因此不会与实际行为漂移
  - **它真的抓到了一次冲突**：`Ctrl+Tab` 同时绑了「切换标签页」和「切换窗格模式」。
    按先来后到保留窗格切换，标签页改到 `Ctrl+PageDown`
  - 验收：设置页显示 16 条、无冲突
- [x] **P6.5** 设置页 ✅ 2026-12-05 **完成**
  - 四个页签：外观（主题、面板停靠）、权限（八组开关）、快捷键、网络（拒绝列表）
  - `Ctrl+,` 打开，`Escape` 关闭
  - **顺带修了一个真实架构缺陷**：权限原本是 `App` 的局部 `useState`，
    设置页读不到、也改不了 —— 说明权限有两份潜在来源。
    已移入 store，动作门与设置页读同一个对象
  - 验收：`Ctrl+,` 打开、快捷键 16 行无冲突、权限 8 组可编辑、域名策略可编辑、`Escape` 关闭
- [x] **P6.6** 打包分发 ✅ 2026-12-05 **完成**
  - `weave/tools/package.mjs`：组装便携版（Electron 运行时 + `resources/app`），
    并写一个**纯 JS 的 store-only zip**（不依赖外部压缩工具）
  - 产物：`release/weave-0.2.0-win-x64/`（358 MB，97 个文件）+ 同名 zip
  - **不含自动更新** —— 便携版，更新即替换文件夹。写清楚比假装有更好
  - `weave/tools/verify-package.mjs`：**13/13**
    | 检查 | 结果 |
    |---|---|
    | 目录、可执行文件、app 载荷、渲染包、主进程、MCP 转发器、示例插件 | ✅ |
    | Electron 运行时完整 | ✅ |
    | **打包版达到窗口就绪** | ✅ 562 ms |
    | **启动后保持运行** | ✅ |
    | **MCP 桥接在打包版里启动** | ✅ |
    | **插件在打包版里加载** | ✅ `started:true` |
  - ⚠️ **踩坑**：一开始用 PowerShell `Start-Process` 启动打包版，进程立刻退出、
    无输出、不建 userData，看起来像打包坏了。**实际是 `Start-Process` 启动 Electron
    不可靠** —— 换成 `child_process.spawn`（与其它验收脚本一致）后立刻正常。
    教训：验证方式本身出错，会把正确的东西判成坏的
- [x] **P6.7** 文档 ✅ 2026-12-05 **完成**
  - `docs/USER-GUIDE.md` —— 用户手册（浏览、操作、浏览器、AI 接入、规则、权限、插件、快捷键、数据位置、已知限制）
  - `docs/PLUGIN-GUIDE.md` —— 插件开发指南（清单格式、最小 MCP 服务器实现、命名空间、面板、安全模型、调试）
  - `docs/RELEASE-0.2.0.md` —— 发布说明（里程碑、验证命令与实测数字、能力、分发、已知限制、安全说明）
  - `.gitignore` 白名单补上 `!/docs/`

---

## 4. Definition of Done

一个任务只有全部满足才算完成：

1. **代码**：实现完整，无 `TODO` 遗留
2. **验收**：该任务列的验收标准逐条通过
3. **自动化**：至少有 1 条 `verify.mjs` 检查覆盖（不能手动验就算完）
4. **回归**：跑完整套 `verify.mjs`，无新增失败
5. **文档**：README 或规格文档同步
6. **无障碍**：新 UI 键盘可达、有可访问名称

---

## 5. 风险登记表

| ID | 风险 | 概率 | 影响 | 对策 | 触发点 |
|---|---|---|---|---|---|
| R1 | `<webview>` 无法附加 CDP | 中 | 高 | 退回 storageState 同步（已验证） | P0.1 |
| R2 | DSH 无 MCP server 侧 | 中 | 高 | 用 `api-remotes` 自绘会话 | P0.2 |
| R3 | 无 git 导致代码丢失/无法协作 | **高** | **高** | P0.5 立即解决 | 现在 |
| R4 | CF 站点需要手机验证 | 中 | 中 | 人工接管兜底 | P2.4 |
| R5 | Playwright 与 Electron Chromium 版本冲突 | 中 | 中 | 采集始终用系统 Chrome | P2.3 |
| R6 | 大目录性能不达标 | 中 | 中 | 虚拟滚动 + 分页 | P1.6 |
| R7 | Electron 内存过高 | 中 | 中 | 标签页按需渲染 | P6.2 |
| R8 | 插件生态冷启动 | 高 | 低 | 首版只求 2 个示例 | P5 |
| R9 | 权限门被误认为安全沙箱 | 中 | 中 | 文档明确"是 UX 门不是沙箱" | P3.6 |
| R10 | ~~GitHub Token 失效，远端仓库无法创建~~ | — | — | ✅ 已解决：有效 Token 已建库并推送 | 已关闭 |

---

## 6. 看板使用规则

1. **任务板是唯一执行视图**。新增工作必须先建任务，不允许"顺手做"。
2. **任务粒度**：不超过 2 天。超过则拆分。
3. **认领**：`claim` 前先 `get` 拿最新 revision。
4. **依赖**：P0.x 未完成时，P1+ 任务标记 `blocked_by`。
5. **写作用域**：任务声明 `write_scopes`，避免并行冲突。
6. **完成**：先跑验收，再 `complete`。不允许"代码写完就标完成"。

---

## 7. 当前迭代（Sprint 1）✅ 已完成 2026-12-05

**目标**：清掉所有地基阻塞项，产出 M1 的可运行骨架。

| 顺序 | 任务 | 状态 | 结论 |
|---|---|---|---|
| 1 | P0.5 版本控制 | ✅ | MinGit + 远端 `oleenwang/ai-native-f` |
| 2 | P0.1 webview + CDP | ✅ | **网站窗格与采集器可合体**（原生 CDP 驱动 guest） |
| 3 | P0.2 DSH 作 MCP Server | ✅ | **不能**；助手面板改内嵌 Web GUI |
| 4 | P0.3 DSH 连 Weave MCP | ✅ | **能**；端到端调用已打通 |
| 5 | P0.4 登录态持久化 | ✅ | `persist:weave` 分区跨重启存活 |
| 6 | P0.6 CI 基线 | ✅ | `check.mjs` 一条命令，含负向验证 |
| 7 | P1.1 Electron 骨架 | ✅ | UI 在 Electron 跑通，沙箱 9/9 |

**Sprint 1 完成标准**：P0 全部打勾 + Electron 窗口能起 + CI 一命令可跑 → **全部达成**。

**回归基线**：原型 35/35 + Electron 9/9。

### 下一迭代（Sprint 2）：M1「地基」收尾

按里程碑定义，M1 = 版本控制 + Electron 外壳 + **真实文件系统**。后两项里外壳已完成，剩：

| 任务 | 说明 |
|---|---|
| P1.2 安全基线加固 | CSP、权限请求拦截、外链策略回归 |
| P1.3 真实文件系统接入 | 用 Node `fs` 替换 `mock/fs.ts`，保持接口不变 |
| P1.4 文件操作 | 新建/重命名/移动/复制/回收站，全部可撤销 |
| P1.5 布局持久化 | 每标签页布局、窗口尺寸、停靠、折叠 |
| P1.6 大目录性能 | 虚拟滚动，万级条目可用 |
| P1.7 真实预览 | 图片/PDF/代码高亮接真实文件 |
---

## M1 实际交付记录（2026-12-06）

### 已完成

| 项 | 交付物 | 验收 |
|---|---|---|
| UI 外壳 | `src/styles/tokens.css`、`shell.css`、`components/Sidebar.tsx`（三态）、`StatusBar.tsx` | Electron 97/97 |
| 侧栏 | 分组折叠、计数、`+`、插件分组标记、底部暂存区、折叠成 46px 图标栏、条目拖放 | 同上 |
| 五视图 | `components/FileList.tsx` + `views/{Icon,List,Content,Wall}View.tsx`，`viewMode` 按目录记忆 | 浏览器 35/35 |
| 地址栏 | `components/LocationBar.tsx` 常驻 input，路径/网址/搜索三判别 | 地址栏 5/5 |
| 知识层 | `electron/events-log.cjs`（哈希链）、`folder-core.cjs`（投影/tombstone/move 保身份） | 知识层 26/26 |
| 知识层 MCP | `weave_folder_init/status/record/search/verify` 五个工具，走 allowlist | 知识层 MCP 27/27 |
| 详情栏 | 移除；预览改由悬停卡片承担 | 浏览器 35/35、Electron 97/97 |
| 打包 | 便携版重建 | 打包 13/13 |

**合计 224 项自动化检查全绿。**

### 本里程碑暴露并修掉的问题

| 问题 | 性质 |
|---|---|
| `assistantDock` 默认改 float 但 App 没有 float 分支 → 助手完全不可见 | 自造回归 |
| `StatusBar` 的 `— 项` 在小字号被读成「一项」 | 可读性 |
| `store.setViewMode` 插入因锚点不匹配静默失败 → 视图切换无效 | 自造回归 |
| MCP 桥接等 `did-finish-load` 启动 → 渲染层变慢后客户端超时 | 自造回归 |
| 三套验收脚本选择器随 UI 改版全失效 | 维护成本 |
| 打包验收 EPERM（残留进程占用 userData） | 环境噪声，已加 `removeDirWithRetry` |
| `weave/NUL.css`（esbuild `--outfile=NUL` 的 Windows 设备名残留） | 自造污染 |

### 仍未做（诚实清单）

- 内容视图摘要是「类型 · 路径」，不是正文/EXIF
- 照片墙是 CSS 色块，未接真实缩略图
- 图标/列表/内容/照片墙全量渲染，>500 条需窗口化
- 知识层签名只有占位，无 Ed25519；无文件锁；尾部截断检测不到
- 助手面板仍只有 mock provider 与内嵌/外部三档，未接真实 DSH GUI
---

## M2–M8 进度记录（2026-12-06）

### 已完成并验收

| 里程碑 | 内容 | 验收套件 |
|---|---|---|
| **M2** | 真实缩略图（Electron `nativeImage`，三层 LRU 按 mtime 失效）、内容视图前两行真实摘要、照片墙/图标视图真实缩略图（无布局跳动） | `verify-thumbnails` 26/26 |
| **M3** | 拼音搜索（6763 字紧凑表 36KB、全拼/首字母/混拼、DP 匹配、高亮 ranges）+ 全文搜索（`mode=name\|content\|all`、编码回退、行号与片段） | `verify-search` 41/41 |
| **M4** | PDF（页数/标题/作者，UTF-16BE 解码）、ZIP（中央目录，ZIP64）、MP4/WebM（moov/mvhd、EBML）元信息预览；打不开时降级说明 + 系统打开按钮 | `verify-previews` 42/42 |
| **M5** | 标签系统（版本化持久化 `weave.tags.v1`、侧栏计数、标签色点、标签过滤搜索）、暂存区（拖入、角标、面板、全部粘贴、copy/move 语义） | `verify-tags` 25/25 |
| **M6** | 本地摄入管道（扫描→差异→事件日志→投影重建，幂等；5s 轮询不用 fs.watch；并发保护） | `verify-ingest` 33/33 |
| **M8** | 自动更新（semver 比较、GitHub Releases、限流/404/超时都折成可读错误、私有仓库 token）+ 设置页「关于」页签 + 已发布 Release v0.2.0 | `verify-updater` 39/39 |

### 当前验收总计：**430 / 430**

```
浏览器原型      35/35
Electron        97/97
地址栏           5/5
知识层          26/26
MCP             21/21
知识层 MCP      27/27
搜索            41/41
缩略图          26/26
预览            42/42
更新            39/39
摄入            33/33
标签            25/25
打包            13/13
```

### 仍未完成

| 项 | 状态 |
|---|---|
| M5 余项：批量重命名增强（模板/编号）、文本差异、双窗格目录对比 | 未做（既有 RenameDialog 只能简单改名） |
| M6 余项：云文档适配器（飞书/Google Docs，走浏览器抽取 + 规则） | 未做（基础设施已备：语义快照 + 规则重放 + 浏览器驱动） |
| M6 余项：向量/全文索引（当前只有路径级检索） | 未做（DuckDB/LanceDB 未引入） |
| M7 插件 v2：Slot UI 插件（替换 iframe 面板） | 未做（当前只有 MCP 能力插件 + iframe 面板） |
| M8 余项：安装器（NSIS）、代码签名 | 未做（便携版） |

### 本轮暴露的问题（已在计划中记录）

- 并行 agent 同时 `push-api` 会 422，需 `git fetch` 后重试；本地/远端历史会因 API 推送分叉，但 tree 一致即内容一致
- `git fetch` 走 HTTPS **可用**（早前判断"git 协议全不通"过于绝对，实际只是 push 不通）
- 并行 agent 的未提交文件会挡住别人的推送（干净工作区守卫），需要协调提交顺序
---

## M5 / M7 补齐（2026-12-06 第二轮）

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M7** | Slot UI 插件机制：`registerSlot` 返回 disposer（归 effect 所有）、`SlotHost` 用 `useSyncExternalStore`、7 个 slot 名；笔记插件从独立 webview 改写为 `sidebar.bottom` 贡献 | `verify-slots` 24/24 |
| **M5** | 双窗格目录对比（大小优先于 mtime、1s 容差、三重上限）+ 文本差异（Hirschberg 线性空间 LCS、并排/统一视图）+ `pane.compare` 动作 | `verify-compare` 44/44 |

### 验收总计：**542 / 542**

```
浏览器原型 35 · Electron 97 · 地址栏 5 · 知识层 26 · MCP 21 · 知识层MCP 27
搜索 41 · 缩略图 26 · 预览 42 · 更新 39 · 摄入 33 · 标签 25
云文档 44 · Slot 24 · 对比 44 · 打包 13
```

### M7 的诚实限制

第一版 Slot **不动态加载外部 JS**（CSP + 沙箱 + 权限模型成本高于本里程碑）。插件 manifest 的
`entry` 只能命中宿主内置表；不认识的 entry 会被跳过而不是崩溃。真正的第三方 Slot 插件需要
「动态模块加载 + 沙箱 + 权限清单」，留待下一版。

另外：7 个 slot 名里只有 `sidebar.bottom` 接了真实宿主，其余 6 个有注册表与渲染基座但未插宿主。

### 仍未完成

| 项 | 状态 |
|---|---|
| M2 余项 | 图标/列表/内容/照片墙仍全量渲染，>500 条需窗口化 |
| M5 余项 | 批量重命名增强（模板/编号）、行内字符级高亮 |
| M6 余项 | 向量/全文索引（当前只有路径检索 + 文档 chunk） |
| M7 余项 | 其余 6 个 slot 接宿主；第三方 Slot 的动态加载与沙箱 |
| M8 余项 | 安装器（NSIS）、代码签名 |
---

## M2 / M6 余项补齐（2026-12-06 第三轮）

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M2** | 四视图窗口化：`useVirtualGrid`（容器内滚动 + ResizeObserver + passive scroll），5000 条时图标视图只渲染 121 个节点、照片墙 63 个；≤200 条保持全量渲染 | `verify-view-virtual` 44/44 |
| **M6** | 全文倒排索引：中文 bigram + 英文双路（整词 + 二元组），posting 存下标不存路径，水位线增量更新，篡改日志拒绝建索引 | `verify-index` 40/40 |

### 验收总计：**626 / 626**

```
浏览器原型 35 · Electron 97 · 地址栏 5 · 知识层 26 · MCP 21 · 知识层MCP 27
搜索 41 · 缩略图 26 · 预览 42 · 更新 39 · 摄入 33 · 标签 25
云文档 44 · Slot 24 · 对比 44 · 窗口化 44 · 索引 40 · 打包 13
```

### 索引的实测数据

| 语料 | docs | terms | index.json | 建索引 | 检索 |
|---|---|---|---|---|---|
| specs 10 份 md（47K 字符） | 10 | 6,639 | 172 KB | 49 ms | 7–9 ms |

### 仍未完成

| 项 | 状态 |
|---|---|
| M5 余项 | 批量重命名增强（模板/编号）、行内字符级高亮 |
| M7 余项 | 其余 6 个 slot 接宿主；第三方 Slot 动态加载与沙箱 |
| M8 余项 | 安装器、代码签名 |
---

## M5 / M7 / M8 收尾（2026-12-06 第四轮）

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M5** | 批量重命名：模板占位符、编号补零、正则、非法字符/保留名/大小写不敏感冲突检测、拓扑排序执行顺序、成环拒绝 | `verify-rename` 26/26 |
| **M7** | 7 个 Slot 全部接到真实宿主，各有一个真实可用的内置贡献（索引状态、知识库区块、知识页签、建索引按钮、空目录提示、暂存提示、便签） | `verify-slots` 49/49 |
| **M8** | PowerShell 安装器（零依赖）：manifest + sha256 校验、快捷方式、注册表项、`-DryRun`、卸载不删用户数据 | `verify-installer` 63/63 |

### 新增：正式回归运行器 `tools/regress.mjs`

之前的验收是手工 PowerShell 循环，套件之间互相污染：单独跑 21/21、批量跑却失败（上一个 Electron 没退干净，仍占端口与 userData）。运行器在每个套件前"杀进程 → 等到进程归零 → 清 userData → 起在独立端口"，失败自动重试一次，把"环境噪声"与"真回归"分开。

### 最终验收：**740 / 740，20 / 20 个套件全绿**

```
浏览器原型 35 · Electron 97 · 地址栏 5 · 知识层 26 · MCP 21 · 知识层MCP 27
搜索 41 · 缩略图 26 · 预览 42 · 更新 39 · 摄入 33 · 标签 25
云文档 44 · Slot 49 · 对比 44 · 窗口化 44 · 索引 40 · 重命名 26
安装器 63 · 打包 13
```

### 本轮修掉的真问题

1. **`内容视图图片行` 断言依赖视口高度**。摘要是懒加载的（IntersectionObserver），图片行在 6 行列表的最后一行、落在视口下方，测试没滚动就去断言它 —— 之前只是碰巧面板够高。修法：测试先 `scrollIntoView`。
2. **`useEffect` 依赖用了 `entry.modified`（对象身份）**。父组件每次刷新都重建对象，effect 反复重跑并取消在途读取。改成依赖派生的字符串 key。
3. **MCP 桥接启动竞态**（上一轮埋的）：改为立即启动 + `runInRenderer` 内部重试。
4. **测试脚手架 EPERM**：`removeDirWithRetry` 统一处理"上一轮进程没退干净"。

### 仍未完成（诚实清单）

| 项 | 状态 |
|---|---|
| M5 行内字符级高亮 | 只做整行着色，字符级是 TODO |
| M7 第三方 Slot 动态加载 | 第一版只认内置表；动态模块 + 沙箱未做 |
| M8 代码签名 | **需要证书，本机没有**，做不了 |
| M6 向量检索 | 只有倒排索引（bigram + 英文双路），没有向量/语义检索 |
---

## M2–M8 收官（2026-12-06）

### 里程碑达成情况

| 里程碑 | 交付 | 状态 |
|---|---|---|
| **M2** | 真实缩略图（Electron nativeImage、三层 LRU）、内容视图真实摘要（前两行 / 图片尺寸 / EXIF）、四视图窗口化（5000 条只渲染 ~120 节点） | 完成 |
| **M3** | 拼音搜索（6763 字紧凑表 36KB、全拼/首字母/混拼、DP 匹配、高亮）+ 全文搜索（name/content/all、编码回退） | 完成 |
| **M4** | PDF（页数/标题/作者）、**Office（docx 标题层级+段落、xlsx 工作表+共享字符串）**、ZIP（含 ZIP64）、MP4/WebM 元信息；不支持时降级说明 + 系统打开 | 完成 |
| **M5** | 批量重命名（模板/编号/正则/冲突检测/拓扑排序）、标签、暂存区、文本差异（Hirschberg LCS + **行内字符级高亮**）、双窗格目录对比 | 完成 |
| **M6** | 本地摄入管道（幂等扫描/差异/tombstone）、云文档适配器（规则包驱动、内容哈希幂等、needs-human 不硬抓）、全文倒排索引（中文 bigram + 英文双路、水位线增量）、检索 MCP 工具 | 完成 |
| **M7** | 能力插件（MCP 子进程）+ Slot UI 插件（7 个 slot 全部接宿主，内置贡献读真实数据） | 完成 |
| **M8** | 便携版打包、PowerShell 安装器（manifest+sha256、快捷方式、注册表项、DryRun）、自动更新（semver、GitHub Releases、私有仓库 token）、性能专项 | 完成 |

### 最终验收：**792 / 792，21 / 21 个套件全绿**

```
01 浏览器原型 35   02 Electron 97    03 地址栏 5      04 知识层 26
05 MCP 21          06 知识层MCP 27   07 搜索 41       08 缩略图 26
09 预览 42         10 Office预览 52  11 更新 39       12 摄入 33
13 标签 25         14 云文档 44      15 Slot 49       16 对比 44
17 窗口化 44       18 索引 40        19 重命名 26     20 安装器 63
21 打包 13
```

一条命令复跑：`node weave/tools/regress.mjs`（含环境清理与单次重试）。

### 性能实测

| 指标 | 数值 |
|---|---|
| 冷启动到窗口可交互 | 703–1161 ms（打包版 562 ms） |
| 10000 项目录滚动 | 65 fps，只渲染 30 行 |
| 5000 项图标视图 | 121 个 DOM 条目 / 728 节点 |
| 渲染进程 JS 堆 | ~10 MB |
| 倒排索引（10 份 md，47K 字符） | 172 KB / 建 49 ms / 查 7–9 ms |
| 拼音表 | 6763 字 / 36 KB / 3.3 µs 一次匹配 |

### 明确未做（不是遗漏，是决定）

| 项 | 原因 |
|---|---|
| **代码签名** | 需要代码签名证书，本机没有；无证书签不了名 |
| **向量 / 语义检索** | 只有倒排索引（字面 + 二元组）。语义检索需要嵌入模型，会把安装体积推高一个量级 |
| **第三方 Slot 动态加载** | 第一版 `entry` 只命中宿主内置表；动态模块 + 沙箱 + 权限清单是独立工程 |
| **`.pptx` / 旧版 `.doc` `.xls`** | 本版只读 docx/xlsx，其余明确返回 `unsupported` 并说明 |
| **云文档真实站点实测** | 规则包与抽取链路已就绪，但没有对真实 Google Docs / 飞书做登录实测 |
| **知识层签名** | `identity.pub` 是显式占位；哈希链能发现篡改，但还不能证明"出自本文件夹" |

### 项目层面留下的经验

1. **并行 agent 必须有互斥的写入域**。共享工作区下 `git add -A` 会把别人在途的文件扫进提交；`push-api` 的干净工作区守卫因此经常互相挡。解决方式是任务级 `write_scopes` + 关键文件单点归属。
2. **验收脚本本身会有 bug**。"内容视图图片行"那条断言依赖视口高度、靠碰巧通过；"扫描不会伪造索引"在功能补齐后就该翻转。测试也要被审。
3. **环境噪声会伪装成回归**。套件间残留进程导致"单独 21/21、批量失败"。`regress.mjs` 的清理 + 重试把这类假失败筛掉了。
4. **把能力做成"文件里自带"而非"产品里锁定"**：知识库是 `.folder/`、规则包是 JSON、适配器是 JSON —— 换成任何 AI 引擎都不影响这些资产。