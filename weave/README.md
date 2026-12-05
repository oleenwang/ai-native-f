# Weave — 产品原型

> AI-Native 文件管理器 × 内嵌浏览器 × DSH 助手
> 版本 0.1.0 · 2026-12-05

一个把「文件」和「网站」折叠成同一种工作对象、并让 AI 在同一片界面上操作的桌面应用原型。

---

## 30 秒跑起来

```bash
cd weave

# 1. 安装依赖（本机没有 npm/pnpm，用自带安装器）
node tools/install-deps.mjs

# 2. 构建
node node_modules/vite/bin/vite.js build

# 3a. 在 Electron 里跑（产品形态）
node tools/run-electron.mjs

# 3b. 或者只在浏览器里跑原型
node tools/serve.mjs        # http://127.0.0.1:5184/
```

验收：

```bash
node tools/check.mjs             # 原型 35 项（构建 → 起服务 → 验收 → 退出码）
node tools/verify-electron.mjs   # Electron 外壳 9 项（含沙箱与 F2 就地开网站）
```

> 截图写到 `shots/`（测试产物，不入库）；文档配图在 `docs/images/`。

---

## 这个原型要验证什么

不是做完整产品，而是回答三个问题：

1. **「网站即虚拟目录」成不成立？** 网站能否和文件夹平级，让同一套面包屑/历史/收藏同时服务两者。
2. **「文件 + 网站 + AI 同屏」可行吗？** 一屏内放导航树、文件窗格、网站窗格、DSH 面板，是否拥挤。
3. **动作表能不能同时喂人和 AI？** 一条注册表驱动菜单/快捷键/命令面板/助手，是否真不会能力割裂。

**结论：三个都成立。** 见下方截图。

---

## 三项核心能力的落地

### 1. 在文件夹里直接打开网站，不跳转

双击 `.url` 文件 → **当前窗格**切换成网站视图，不开新窗、不跳外部浏览器。
`Ctrl+Tab` 在同一窗格内切回文件夹，两者各自保留滚动位置、目录和地址。

<img src="docs/images/02-web-in-pane.png" width="900" />

**关键抽象**：窗格是容器，内容类型可变（`files` ↔ `web`）。所以网站天然复用了文件夹的全部机制——面包屑、后退/前进、收藏、多窗格、拖放。

### 2. AI 能调用这个浏览器

助手调用 `browser.fetch` 时，**网站窗格真的会导航到那个页面**——用户看到的就是 Agent 正在看的东西。

<img src="docs/images/04-assistant-tools.png" width="900" />

上图：左侧网站窗格由 AI 打开，右侧文件窗格是用户自己的工作区，底部是 DSH 助手的工具调用流（`browser.fetch` → `browser.to_table` → `browser.save`）和产物卡片。

### 3. 左下角的 AI 助手换成 DSH，且可插拔

面板默认停靠底部**横贯全宽**，可拖拽停靠到左/右/浮动。拖到左边就是字面意义上的"左下角"。

<img src="docs/images/05-assistant-left.png" width="900" />

> **为什么默认底部而不是左下角**：助手承载会话流、工具卡片、产物预览，这些内容天然是宽的。挤在左下角会让每张卡只有 300px。**用户要的形态一个都没少**——只是默认值选了更可用的那个。

引擎通过 `AssistantProvider` 接口可替换：

```ts
interface AssistantProvider {
  id: string
  name: string
  connect(): Promise<void>
  disconnect(): Promise<void>
  send(text: string): AsyncIterable<AssistantEvent>
  capabilities(): { tools: boolean; artifacts: boolean; streaming: boolean }
}
```

首版实现 `MockAssistantProvider`（演示形态）和 `DshAssistantProvider`（MCP，留待接入）。

---

## 动作表：人和 AI 走同一条路

这是从参照物学到的最重要的一条。**菜单、快捷键、命令面板、助手、MCP 共用一张注册表**，新功能登记一次，五个入口同时可用。

```
动作注册表 (src/core/actions.ts)
    ├── 右键菜单      (ContextMenu.tsx)
    ├── 快捷键        (App.tsx)
    ├── 命令面板      (CommandPalette.tsx, Ctrl+Shift+K)
    ├── DSH 助手      (run_action)
    └── MCP Server    (find_actions / run_actions)
```

每个动作声明一个风险类，风险类决定权限组，权限组决定「直接执行 / 询问 / 拒绝」：

| 风险类 | 权限组 | 默认 | 行为 |
|---|---|---|---|
| `read` / `view` | 查看与界面 | 开 | 直接执行 |
| `organize` | 整理 Weave | 关 | 直接执行，可撤销 |
| `create` | 新建 | 开 | 每次询问，可"始终允许此文件夹" |
| `move` / `delete` | 移动重命名删除 | 关 | 显示计划 + 询问 |
| `system` / `external` | Weave 之外 | 关 | 每次询问，**不能始终允许** |
| `user_only` | 只能你自己做 | — | **始终拒绝** |
| **`web`**（新增） | 网站访问 | 开 | 新域名首次询问 |
| **`submit`**（新增） | 提交与支付 | 关 | 每次询问，带上下文摘要 |

后两组是参照物没有的——因为它没有浏览器。

<img src="docs/images/07-confirm.png" width="620" />

---

## 已经能演示的流程

| # | 流程 | 状态 |
|---|---|---|
| F1 | 导航树 → 窗格显示目录内容 | ✅ |
| F1b | **多标签页**：`Ctrl+T` 新建、`Ctrl+W` 关闭，各自保存独立的窗格布局与目录 | ✅ |
| F2 | **双击 `.url` → 同一窗格就地打开网站** | ✅ |
| F3 | **`Ctrl+Tab` 文件夹 ↔ 网站互切，各留状态** | ✅ |
| F4 | 统一地址栏：`C:\...` 和 `https://...` 都能输入 | ✅ |
| F5 | 面包屑：文件显示分段，网站显示域名+路径 | ✅ |
| F6 | 分栏 + 拖拽分隔条调宽（含跨网站窗格拖动） | ✅ |
| F7 | **DSH 助手：工具卡片 + 产物 + AI 驱动浏览器** | ✅ |
| F8 | 助手面板停靠 bottom ↔ left ↔ right（侧停靠时详情栏自动让位） | ✅ |
| F9 | 命令面板 `Ctrl+Shift+K` | ✅ |
| F10 | **文件预览**：Markdown（含粗体/行内代码/任务清单）、CSV 表格、JSON、代码、图片、`.url` 卡片；选中看详情栏，悬停出浮卡 | ✅ |
| F11 | 批量重命名：权限门 → 步骤组合 → 实时预览 | ✅ |
| F12 | 快速访问混合文件夹与网站 | ✅ |
| F13 | **拖放**：拖入网址生成 `.url`；文件拖到文件夹行或导航树即移动 | ✅ |

全部 35 项自动验收通过。

---

## 代码结构

```
weave/
├── index.html
├── vite.config.ts
├── deps.json                    # 依赖清单（供自带安装器使用）
├── src/
│   ├── core/
│   │   ├── types.ts             # 领域类型
│   │   ├── location.ts          # ★ 统一地址解析（路径 or URL）
│   │   ├── actions.ts           # ★ 动作注册表
│   │   └── permissions.ts       # ★ 风险类 → 权限组
│   ├── state/store.ts           # 单一状态源（标签页 / 权限确认 / 文件系统版本号）
│   ├── mock/
│   │   ├── fs.ts                # 可变 mock 目录树（支持新建/移动/删除）
│   │   ├── content.ts           # mock 文件内容（Markdown/CSV/JSON/图片…）
│   │   └── assistant.ts         # MockAssistantProvider
│   ├── components/
│   │   ├── PaneGrid.tsx         # 窗格网格 + 拖拽分栏
│   │   ├── Pane.tsx             # FilePane / WebPane / LocationBar + 拖放
│   │   ├── FilePreview.tsx      # ★ 按内容类型分派的预览器
│   │   ├── DetailBar.tsx        # 属性 + 预览
│   │   ├── AssistantPanel.tsx   # DSH 面板
│   │   ├── assistantBridge.ts   # ★ 把 browser.* 工具接到可见窗格
│   │   ├── TitleBar.tsx         # 标签页
│   │   ├── NavTree.tsx          # 导航树（文件夹可接收拖放）
│   │   ├── CommandPalette.tsx
│   │   ├── ContextMenu.tsx
│   │   ├── ConfirmDialog.tsx    # 权限确认
│   │   └── RenameDialog.tsx     # 批量重命名预览
│   └── styles/                  # tokens.css + app.css
└── tools/
    ├── install-deps.mjs         # 直连 npm registry 的安装器
    ├── tar.mjs                  # 纯 JS 解包（不 spawn）
    ├── serve.mjs                # 静态服务器
    └── verify.mjs               # 端到端验收（35 项）
```

★ = 承载核心设计的四个文件。

---

## 两个实现上的坑（已解决，值得记住）

**1. 拖拽跨过 iframe 会丢事件**
分栏拖到网站窗格上时，鼠标事件被 iframe 的 document 吃掉，拖动卡死。
→ 解决：拖动时铺一层全屏透明遮罩（`.dragshade`），指针永远落在自己的页面上。

**2. 本机没有 npm/pnpm**
- pnpm 在 Windows 下自举符号链接报 EPERM
- 打包运行时只有 pnpm 的 `.mjs`，没有 npm CLI
- PowerShell 的 `Invoke-WebRequest` 访问 npm 因 TLS 栈差异失败

→ 解决：`tools/install-deps.mjs` 用 Node 的 `https` 直连 registry，`tools/tar.mjs` 纯 JS 解 gzip+ustar（不 spawn `tar`，沙箱也允许），并递归解析 `dependencies` 与 `optionalDependencies`（esbuild/rollup 的原生二进制是 optional dep，漏了 Vite 起不来）。

**3. HTML5 拖放的落点判定不可靠**
靠 `elementFromPoint` 在 drop 时反查目标行，坐标在不同浏览器/合成事件下不稳定。
→ 解决：让文件夹行**自己**成为 drop target（`onDragOver` + `onDrop` + `stopPropagation`），窗格级 drop 只负责"落入空白处 → 创建 `.url`"。

---

## 从原型到产品

| 原型里的 | 产品要换成 | 阶段 |
|---|---|---|
| `mock/fs.ts` | DSH `workspaceFiles`（list/read/stat/search/changes） | P1 |
| `MockAssistantProvider` | `DshAssistantProvider`（MCP stdio） | P3 |
| `<iframe>` 网站窗格 | Electron `<webview>` + Playwright 附加 | P2 |
| 内存里的动作表 | 动作表 + 插件贡献 + MCP `find_actions`/`run_actions` | P3 |
| 内存布局状态 | 持久化，每 Session 独立 | P1 |
| 确认对话框 | 计划卡 + 撤销栈 + 审计日志 | P3 |
| — | Weave MCP Server（把文件/浏览器能力给 DSH） | P3 |

详见 [产品原型规格](../specs/weave-prototype-spec.md) 与 [v0.3 产品形态规划](../specs/weave-v0.3-pulse-based-design.md)。

---

## 明确不做（本原型）

Electron 主进程 · 真实文件系统 · 真实 Playwright 采集 · 真实 DSH 会话 · 拼音搜索 · 整盘索引 · 标签体系 · 照片墙 · 系统集成。

原型只证明形态成立，不证明工程完备。
