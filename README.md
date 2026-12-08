# Weave

**AI 原生的文件管理器。** 文件、网页、AI 助手在同一片界面上工作。

[下载最新版](https://github.com/oleenwang/ai-native-f/releases/latest) · [反馈问题](https://github.com/oleenwang/ai-native-f/issues) · [设计文档](specs/)

---

## 它解决什么问题

传统文件管理器假设你**知道文件在哪**。但真实的工作是：

- 「把上周下载的那批报表整理一下」
- 「这个网页上的表格，能不能存成文件」
- 「三个月前的设计稿在哪」

Weave 的做法是：**文件管理器和浏览器是同一种窗格**，然后通过 MCP 让**你已经在用的 AI** 直接操作它们。

不是"Weave 自带一个聊天框"，而是：你打开 Cursor / Claude Code / DSH，它就能读写你在 Weave 里打开的文件和网页。

## 三个核心能力

### 1. 文件与网页是同一种东西

一个窗格可以打开文件夹，也可以打开网站。标签页同时容纳两者，工作区把「素材 → 项目 → 交付」保存成一组可恢复的组合。

- 五视图：详情 / 图标 / 列表 / 内容 / 照片墙
- 悬停预览：Markdown、代码高亮、CSV、PDF、视频、Office、ZIP 条目、图片真实尺寸
- 多窗格、目录对比、文本差异、批量重命名（先看结果再执行）
- 本地知识层：每个文件夹可以在自己的 `.folder/` 里建事件日志和索引，删掉应用也不丢
- 撤销是**全局**的，跨目录、跨重启

### 2. 让任何 AI 接进来（MCP）

设置 → AI，点一下就接上：

**DSH · Codex · WorkBuddy · Claude Code · Cursor · Qoder · opencode**

每个 AI 是一个**插件**（一份 JSON 描述"配置文件在哪、用什么格式"），所以某个工具改了配置格式，改插件即可，不用等 Weave 发新版。也可以从「插件市场」粘贴任意 URL 安装。

接上之后，AI 拿到 **29 个 MCP 工具**：

```
weave_get_context     看你现在打开了什么
weave_list_dir        列目录
weave_read_file       读文件（有大小上限）
weave_index_search    按内容搜索（中英混排、不用分词）
weave_folder_scan     扫描目录，把变化写进 .folder
weave_browser_snapshot 读当前网页的语义快照
weave_run_action      执行动作表里的动作（和用户点按钮走同一张表）
weave_reveal          在界面里定位一个文件
...
```

### 3. AI 操作是可控的

三个机制，缺一不可：

| 机制 | 作用 |
|---|---|
| **按范围授权** | 「这个文件夹 · 30 分钟」——授权期内 AI 连续操作不再弹卡 |
| **执行前预演** | 确认卡逐条列出会发生什么（`a.jpg → 2024/a.jpg`），带 ⚠ 覆盖警告 |
| **执行后审计** | 每一次 AI 操作留痕：谁、何时、对什么、结果如何 |

删除**不可撤销**（文件在系统回收站，Weave 会如实说明，不假装能撤）。移动、重命名、新建文件夹可以撤销。

## 下载与运行

Windows 10 / 11 x64，**便携版**，解压后直接运行 `Weave.exe`。不安装、不写注册表。

> **未签名**，SmartScreen 可能提示「Windows 已保护你的电脑」——
> 点「更多信息」→「仍要运行」。

## 自己构建

```bash
git clone https://github.com/oleenwang/ai-native-f
cd ai-native-f/weave

# 装依赖（这台开发机没有全局 npm/pnpm，用自带安装器）
node tools/install-deps.mjs

# 构建
node node_modules/vite/bin/vite.js build

# 跑起来
node tools/serve.mjs        # 浏览器原型 http://127.0.0.1:5184/
node tools/run-electron.mjs # Electron 版
```

### 验收

这个项目的验收标准是**可度量的**，不是"我觉得没问题"：

```bash
node tools/regress.mjs
```

```
1171 / 1171 项通过
39 / 39 个套件全绿
flake 0（没有任何套件靠重试变绿）
```

39 个套件按**缺陷类别**组织（不是按功能）：属性不变量、崩溃安全、状态完整性、
异常注入、交付形态、AI 接入端到端、时序竞态……

其中几条值得说明：

- **崩溃安全**：往持久化文件写入的中途 `SIGKILL`×12 轮，验证不产生半截数据
- **交付形态**：对**打包后的 `Weave.exe`** 跑，不是只跑源码
- **AI 接入端到端**：真 stdio JSON-RPC 连 MCP，列 29 个工具并真的调用，验证工具能驱动界面

### 测试质量

`npm run mutation` 用变异测试衡量"测试能不能抓到 bug"：

| 模块 | 变异得分 |
|---|---|
| undo-log | 84.38% |
| content-hash | 77.07% |
| 合计 | **81.69%**（门槛 80，低于就失败） |

语义等价的变异显式标注理由，不刷数字。

## 技术栈

Electron 45 · React 18（别名到 Preact）· TypeScript · Vite 5

设计取舍：

- **渲染层不用 CDP 驱动浏览器**，而是 `<webview>` + `executeJavaScript` —— 这是能通过 Cloudflare Turnstile 的关键
- **图片走自定义协议**（`weave-file://`）而不是 base64 过 IPC：3000×2000 的图预览只要 ~250ms
- **首屏 250 KB**，冷启动 642ms

## 状态

早期版本，能用但还很粗。已知限制：

- Windows only（macOS/Linux 未验证）
- 未签名
- 没有安装器（便携版）
- 索引是手动的，不是实时的

## 许可证

[MIT](LICENSE)
