# Weave v0.3：以 Pulse 为参照的文件管理器 + 内嵌浏览器 + DSH 助手

> 参照物：[jimmgreen/pulse](https://github.com/jimmgreen/pulse)（v1.0.59，C++20/Win32/Direct2D，Apache-2.0，2366 star）
> 技术栈：**自研规划**（不 fork Pulse）
> 运行环境基准：DSH Desktop `@deepseek-ai/dsh-desktop-runtime` v0.2.2-rc.5（Windows）
> 2026-12-05

---

## 0. 本轮结论

上一版规划（v0.2）把产品定义为"DSH 的浏览器插件"。本轮引入 Pulse 作为参照后，形态发生了**根本性调整**：

| 维度 | v0.2 | **v0.3** |
|---|---|---|
| 宿主 | DSH Web GUI（浏览器标签页） | **自研桌面应用**（文件管理器为主界面） |
| 文件管理器 | 复用 DSH 侧栏 | **自研，多窗格**（对标 Pulse） |
| 浏览器位置 | DSH 右侧栏 | **文件窗格内嵌**，与文件同层 |
| AI 助手 | DSH 会话 | **左下角常驻面板 = DSH**，可插拔 |
| 技术栈 | JS/TS（DSH 插件） | **Electron + React/TS**（自研） |

**为什么改**：用户的三条要求——"文件夹管理参照 Pulse"、"左下角 AI 助手换成 DSH"、"文件夹里直接打开网站"——本质上是**要求一个独立的桌面应用**，而不是 DSH 的一个侧栏插件。在 DSH 侧栏里做不出 Pulse 那种多窗格工作台。

### 0.1 但 DSH 仍然是引擎，不是 UI

这是关键的架构分工：

```
┌─────────────────────────────────────────────────────────────┐
│  Weave 桌面应用（自研，Electron）                              │
│  ┌──────────┬────────────────────────────┬────────────────┐ │
│  │          │                            │                │ │
│  │  导航树   │      文件窗格 / 浏览器窗格      │  DSH 助手面板  │ │
│  │          │   ┌────────┬────────┐       │  (左下角)      │ │
│  │  驱动器   │   │ 文件   │ 网站   │       │  ┌──────────┐  │ │
│  │  快速访问 │   │ 窗格   │ 窗格   │       │  │  会话流   │  │ │
│  │  工作区   │   └────────┴────────┘       │  │  工具调用  │  │ │
│  │          │                            │  │  产物预览  │  │ │
│  │  [DSH]   │                            │  └──────────┘  │ │
│  └──────────┴────────────────────────────┴────────────────┘ │
└─────────────────────────────────────────────────────────────┘
              ▲                              ▲
              │                              │
    ┌─────────┴─────────┐          ┌─────────┴─────────┐
    │ DSH Host 进程      │          │ Playwright 浏览器  │
    │ (Agent/会话/工具)  │          │ (采集 + clearance) │
    └───────────────────┘          └───────────────────┘
```

**DSH 以 MCP Server 身份嵌入**：Weave 应用内嵌（或连接）DSH，DSH 通过 MCP 把能力暴露给 Weave，同时 Weave 把自身的文件/浏览器能力作为 MCP 暴露给 DSH。**双向**。

---

## 1. 参照物分析：Pulse 值得学什么、不该学什么

### 1.1 Pulse 的真实形态（已核实）

| 维度 | 事实（来源：`README.md` / `sdk/native/README.md`） |
|---|---|
| 定位 | Windows 现代文件管理器，1.0.59，Apache-2.0 |
| 技术栈 | C++20、Win32、Direct2D、DirectComposition；后台任务与独立进程承担文件系统/索引/预览/Shell 工作 |
| 窗口结构 | 多窗格（左右/上下/三栏/四宫格）、每个标签页保留自己的目录组合与布局、窗格可拖动换位 |
| 工作区 | "素材 → 项目 → 交付"保存成工作区，名称/颜色/层级区分 |
| 视图 | 详细信息/图标/列表/内容/照片墙，**各保留自己的排序、分组、列设置** |
| 双栏对比 | 标出仅在一侧/较新/较旧/不同 |
| 预览 | Markdown、代码高亮、PDF、CSV/TSV/XLSX、JSON/XML 折叠树、Notebook、DOCX/EPUB、图片/GIF/WebP/APNG/视频；悬停预览卡 + 详情侧栏 |
| 搜索 | 整盘索引（PulseIndex 服务）、拼音全拼/首字母/多音字、全文搜索增强包、Alt+Space 快速搜索 |
| 组织 | 别名（Shift+F2）、标签（智能视图）、暂存盘、文本差异 |
| 批量重命名 | 步骤化规则 + 实时预览 + 冲突处理 + 撤销；**支持一句话生成规则** |
| 集成 | 默认文件管理器、Win+E、托盘、Shell 右键菜单 |
| 插件 | 原生 C ABI SDK（预览号 3），同进程 DLL，非沙箱 |

### 1.2 Pulse 的 AI 设计（最值得学的部分）

Pulse 的 AI 分三层，**这个分层比它的 UI 更值得借鉴**：

| 层 | 载体 | 权限模型 |
|---|---|---|
| **内置助手** | Ctrl+J 打开，自配 DeepSeek/本地模型 | 先给方案 → 用户确认 → 执行；可成组撤销 |
| **MCP（外部 AI 应用）** | `pulse.exe --mcp-stdio` | 6 个权限分组，按风险类自动归组 |
| **增强包 SDK** | 原生 C ABI | 声明式清单 + 哈希/签名 |

**Pulse 的权限分级（风险类 → 分组）**：

| 风险类 | MCP 分组 | 默认 | 打开后 |
|---|---|---|---|
| Read / View | 查看与界面 | **开** | 直接执行 |
| Organize | 整理 Pulse | 关 | 直接执行，可撤销 |
| Create | 新建 | 开 | **每次询问**，可"始终允许这个文件夹" |
| Move / Delete | 移动重命名删除 | 关 | 每次显示计划并询问 |
| System / External | Pulse 之外的效果 | 关 | 每次询问，**不能始终允许** |
| UserOnly | 只能你自己做 | — | **始终拒绝** |

**这套分级直接可抄**——它比我在 v0.2 里设计的 L0–L3 更成熟，因为它和"动作表"耦合：菜单、快捷键、命令面板、内置助手、MCP **共用同一张动作表**，新功能登记一次，五个入口同时可用。

> **这是本次调研最大的收获**：不要为 AI 单独设计工具集。AI 应该调用**和人一样的动作**，只是多一层权限门。这样 UI 和 AI 天然一致，不会出现"AI 能做但界面做不到"的割裂。

### 1.3 不该学的

| Pulse 的做法 | 为什么不学 |
|---|---|
| C++20 / Direct2D / 自绘 | 我们的差异化在 AI + 浏览器，不是渲染性能。自研成本高、生态差 |
| 同进程原生 DLL 插件 | 非沙箱、崩溃会拖垮宿主、ABI 预览期不稳定。**我们用 MCP + 进程隔离** |
| PulseIndex 独立索引服务 | 规模问题，后置。DSH 的 `workspaceFiles.search`（ripgrep）已够用 |
| 声明式 JSON 增强包 | Pulse 自己已经删掉了这条路线（见其路线图 P0.6） |
| 拼音搜索、全文索引等 | 与核心诉求（浏览器 + AI）无关，后置 |

### 1.4 我们的差异化：Pulse 缺的两块

Pulse 有极好的文件管理，但：

1. **网站只能在外部浏览器打开** —— "不需要去多次跳转"正是这一点的痛点；
2. **AI 助手是封闭的** —— 内置助手用自配模型，外部 AI 通过 MCP 接入，但**外部 AI 拿不到 Pulse 的浏览能力**，因为 Pulse 没有浏览器。

**我们的两个原创点，正好补上 Pulse 的两个洞**。

---

## 2. 产品形态

### 2.1 三项核心需求的落地

#### 需求 A：文件夹管理参照 Pulse

对标，但收敛：

**做**：多窗格（2–4 栏）、每标签页独立目录组合与视图、路径栏（面包屑）、侧栏（驱动器/快速访问/工作区）、四种视图（详细信息/图标/列表/大图）、排序与列设置、悬停预览 + 详情侧栏、批量重命名（步骤 + 预览 + 撤销）、暂存盘、搜索（名称 + 内容）、双栏对比。

**不做**（首版）：照片墙、拼音搜索、整盘索引服务、标签/别名体系、默认文件管理器接管、USB/手机/NAS/云盘、Shell 右键集成。

#### 需求 B：左下角 AI 助手换成 DSH，可插件化

**布局**：左下角一个可折叠/可拖拽的常驻面板 = **DSH 嵌入式会话**。

```
┌──────────────────────────────────────────────────────┐
│ 导航树 │        文件窗格 / 网站窗格        │  预览    │
│        │                                    │  侧栏    │
│        │                                    │          │
├────────┴────────────────────────────────────┴──────────┤
│  DSH 助手面板（左下角，可拖拽改变尺寸/停靠到任意边）      │
│  ┌──────────────────────────────────────────────────┐  │
│  │ [会话] [产物] [日志] [设置]                       │  │
│  │  用户: 抓取这个网站的套餐列表并存成 csv            │  │
│  │  DSH: ▸ browser.fetch(example.com)  ✓ 12 条       │  │
│  │  ▸ browser.to_table(...)          ✓ → plans.csv   │  │
│  │  [文件已保存到 data/example.com/plans.csv]        │  │
│  └──────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────┘
```

**"可插件化"的准确含义**（三层，都要做）：

| 层 | 含义 | 实现 |
|---|---|---|
| **L1 面板可插拔** | 面板位置/尺寸/停靠边/是否显示，持久化 | Weave 设置 + `localStorage`/配置文件 |
| **L2 引擎可替换** | 助手内核可换：DSH / 其他 MCP 客户端 / 纯对话 | **统一 MCP 客户端抽象**：`AssistantProvider` 接口 |
| **L3 能力可扩展** | 新增能力靠插件，不改主程序 | Weave 自身的插件协议（MCP 工具 + 声明式面板） |

L2 是关键：**DSH 是一个 provider，不是硬编码的依赖**。这样：
- 不装 DSH 时，Weave 仍是纯文件管理器 + 浏览器（可用其他 MCP 客户端）
- 换模型/换 agent 框架不用重写 Weave
- DSH 自己的插件体系（tools/skills/presets/bundles）**天然透传**——用户在 DSH 里装的东西，在 Weave 里直接可用

#### 需求 C：文件夹里直接打开网站，不多次跳转

这是"融合"最直观的一步。**网站窗格和文件窗格平级，同一个位置切换**：

```
┌─────────────┬──────────────────┬─────────────┐
│  导航树      │   文件窗格         │  网站窗格    │
│             │  ┌─────────────┐ │ ┌─────────┐ │
│  驱动器      │  │ 📁 项目A     │ │ │ example │ │
│  快速访问    │  │ 📁 素材       │ │ │  .com   │ │
│  工作区      │  │ 📄 notes.md  │ │ │         │ │
│             │  │ 🌐 example.com│ │ │ [网页]  │ │
│             │  └─────────────┘ │ └─────────┘ │
│             │        ↕ 切换     │      ↕      │
│             │   （同一个窗格位置） │            │
└─────────────┴──────────────────┴─────────────┘
```

**关键设计：窗格是"容器"，内容类型可变。**

| 机制 | 描述 |
|---|---|
| **就地打开** | 双击 `.url` 文件 / 右键"用浏览器打开" → **当前窗格**切到网站视图，不开新窗、不跳外部浏览器 |
| **平铺切换** | 同一窗格内 `Ctrl+Tab` 在"文件夹 ↔ 网站"之间来回，**保留各自状态**（滚动位置、目录、地址） |
| **网站即文件夹** | 一个"网站窗格"在语义上是**一个虚拟目录**。网站有层级（路径 = URL 路径），于是网站导航 = 文件夹导航，同一套面包屑/后退/前进/收藏 |
| **地址栏统一** | 一个输入框，既能输入 `C:\Users\...` 也能输入 `https://...`，自动识别 |
| **书签即快速访问** | 收藏的网站出现在左侧"快速访问"，与文件夹并列 |
| **拖入即打开** | 把 `.url` / `.webloc` 拖进窗格 → 就地打开网站；把网页链接拖进文件窗格 → 生成 `.url` 文件（**反向**） |

> **"网站即虚拟目录"是让融合真正成立的关键抽象**。一旦网站被建模成目录，现有的全部文件夹机制（面包屑、后退、收藏、拖放、多窗格、对比）就自动复用于网站，不需要第二套逻辑。

### 2.2 整体信息架构

```
Weave
├── 窗口
│   ├── 标题栏（标签页 + 窗口标签）
│   ├── 主区
│   │   ├── 左侧栏：驱动器 / 快速访问（文件夹+网站）/ 工作区
│   │   ├── 中央：窗格网格（2-4 栏，可拖拽分屏）
│   │   │   └── 窗格内容类型：FilePane | WebPane | PreviewPane | DiffPane
│   │   └── 右侧栏：详情 / 预览 / 产物
│   └── 底部：DSH 助手面板（可停靠到任意边，可折叠）
├── 引擎
│   ├── 文件引擎（DSH workspaceFiles 服务）
│   ├── 浏览器引擎（Playwright + 系统 Chrome）
│   └── AI 引擎（DSH via MCP，双向）
└── 插件
    ├── MCP 工具插件（能力扩展）
    └── 声明式面板插件（UI 扩展）
```

---

## 3. 技术栈规划

### 3.1 选型

| 层 | 选型 | 理由 |
|---|---|---|
| **外壳** | **Electron** | ① 复用 DSH 的 Electron 运行时经验 ② 内置 Chromium，`<webview>` 天然 ③ Node = Playwright 与 MCP 客户端同进程 ④ 团队熟悉度 |
| **渲染** | React + TypeScript + Vite | DSH 客户端本身就是这个栈，组件/主题/无障碍规范可复用 |
| **样式** | CSS Modules + 主题 token（`--dsw-alias-*` 同构） | 与 DSH 视觉一致 |
| **文件引擎** | DSH Host 的 `workspaceFiles` 服务 | 已验证：list/read/stat/search/changes，ripgrep 全文搜索 |
| **浏览器引擎** | `playwright-core` + 系统 Chrome | **已实测**：Chrome 155 可驱动，无需下载浏览器 |
| **AI 引擎** | DSH via **MCP**（stdio 优先 / streamable-http） | DSH 已挂载 `mcpManager`，支持 stdio |
| **插件协议** | MCP tools + 声明式 JSON 面板 | 复用 DSH 生态；避免 Pulse 的原生 DLL 同进程风险 |

### 3.2 为什么是 Electron 而不是 Tauri / 原生

| 方案 | 判断 |
|---|---|
| **Electron** ✅ | Chromium 内置 = 浏览器窗格零成本；Node 与 Playwright/MCP 同进程；DSH 本身是 Electron，团队熟悉；代价是内存 ~150MB |
| Tauri | 省内存，但需要 Rust + webview 差异处理 + 仍要装 Chrome 给 Playwright。**收益不抵复杂度** |
| 原生 C++（仿 Pulse） | 渲染/性能无敌，但开发速度慢十倍，且**与 AI/浏览器的整合成本极高**。我们的差异化不在这里 |

**结论：Electron。** 内存问题在 v1 用"标签页按需渲染"缓解。

### 3.3 进程架构

```
┌─ Weave 主进程 (Electron main) ─────────────────────────┐
│                                                          │
│  ┌─ Renderer ───────────────────────────────────────┐   │
│  │  React UI: 导航树 / 窗格网格 / DSH 面板 / 预览      │   │
│  └───────────────────────────────────────────────────┘   │
│      │ preload (contextBridge, 最小 API 面)              │
│      ▼                                                   │
│  ┌─ Host 进程 ──────────────────────────────────────┐   │
│  │  WindowManager  窗格布局与状态                       │   │
│  │  FileService    -> DSH workspaceFiles (IPC)        │   │
│  │  BrowserService -> Playwright (持久化 Chrome)       │   │
│  │  McpClient      -> DSH (stdio / http) 双向          │   │
│  │  PluginHost     -> 加载 MCP 插件 + 声明式面板      │   │
│  │  AssistantHost  -> AssistantProvider 实现          │   │
│  └───────────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────────────┘
```

**Playwright 必须在主进程**（Node 环境），不能放 renderer。浏览器窗格用 Electron `<webview>` 或 `<iframe>` 显示。

> **一个关键问题**：浏览器窗格里的页面，和 Playwright 采集用的 Chrome，是两个浏览器。
> 这正是 v0.2 已经解决过的问题——**用 `storageState` 同步 cookie**，让两者共享登录态与 Cloudflare clearance。
> 用户在窗格里看到的页面由 `<webview>` 承载；Playwright 采集用独立持久化 profile；两者通过 storageState 交换 cookie。

---

## 4. AI 引擎：DSH 的双向接入

### 4.1 方向一：Weave → DSH（把 Weave 能力给 AI）

Weave 暴露一个 MCP Server，DSH 连接它。工具设计**对标 Pulse 的动作表思想**——不另造一套，而是复用同一份动作：

```
# 文件域
weave.list_dir(path)           -> 目录条目
weave.read_file(path, range)   -> 文本/字节
weave.search(query, opts)      -> ripgrep 搜索
weave.write_file(path, content)-> 写入
weave.move/copy/delete(paths)  -> 文件操作（高风险，走权限门）
weave.reveal(paths)            -> 在 Weave 界面定位并选中

# 浏览器域
weave.browser_open(url)        -> 打开/复用窗格
weave.browser_read(tabId)      -> 语义快照（压缩后的可交互元素）
weave.browser_click(selector)  -> 点击
weave.browser_fill(fields)     -> 批量填表
weave.browser_extract(sel,schema) -> 结构化抽取
weave.browser_save(as)         -> 落盘为工作区文件

# 上下文域
weave.get_context()            -> 当前窗格布局、路径、选择、打开的网站
weave.run_action(action, args) -> 复用同一张动作表
```

**`weave.run_action` 是最重要的一招** —— 直接把 Pulse 那套"菜单/快捷键/命令面板/AI 共用一张动作表"搬过来。AI 调用的就是用户能点的动作，不会出现能力割裂。

### 4.2 方向二：DSH → Weave（把 DSH 能力给 UI）

DSH 以 MCP Server 身份被 Weave 连接，暴露：
- 会话管理（新建/恢复/fork）
- Agent 回合（发送消息、流式接收）
- 工具调用流（渲染成可交互卡片）
- 产物（`present` 出来的文件 → 直接在 Weave 里打开）
- 任务、子 agent、定时任务

**这正是 DSH 已有的 `api-remotes` / `typertGateway` 能力**，无需自研协议。

### 4.3 权限模型：抄 Pulse 的六组分级

Weave 自己实现一层权限门（因为 AI 通过 MCP 调用 Weave，Weave 才是宿主）：

| 分组 | 默认 | 行为 | 对应 Pulse |
|---|---|---|---|
| 查看与界面 | 开 | 直接执行 | `view` |
| 整理 Weave | 关 | 直接执行，可撤销 | `organize` |
| 新建 | 开 | 每次询问，可"始终允许此文件夹" | `create` |
| 移动/重命名/删除 | 关 | 每次显示计划并询问 | `files` |
| Weave 之外的效果 | 关 | 每次询问，不能始终允许 | `external` |
| 只能你自己做 | — | 始终拒绝 | `locked` |

**额外加一组**（Pulse 没有，因为 Pulse 没有浏览器）：

| 分组 | 默认 | 行为 |
|---|---|---|
| **网站访问** | 开（只读公开页） | 访问新域名首次询问；提交表单归入"移动/重命名/删除"同级 |
| **提交与支付** | 关 | 每次询问，带上下文摘要；**绝不做静默支付** |

### 4.4 助手面板的可插拔性

```ts
interface AssistantProvider {
  id: string
  name: string
  connect(): Promise<void>
  disconnect(): Promise<void>
  send(text: string, ctx: WeaveContext): AsyncIterable<AssistantEvent>
  capabilities(): { tools: boolean; artifacts: boolean; streaming: boolean }
}

class DshAssistantProvider implements AssistantProvider { /* MCP client */ }
class McpAssistantProvider implements AssistantProvider { /* 任意 MCP 客户端 */ }
class NullAssistantProvider implements AssistantProvider { /* 未配置 */ }
```

**好处**：不装 DSH 也能用 Weave；未来接别的 agent 框架不用改主程序。

---

## 5. 插件体系

### 5.1 两类插件

| 类型 | 载体 | 用途 | 例子 |
|---|---|---|---|
| **能力插件** | MCP Server（stdio / http） | 提供新工具 | 云盘同步、数据库连接、翻译、OCR |
| **面板插件** | 声明式 JSON + 可选前端资源 | 新 UI 面板/工具栏项 | 自定义预览器、导出器、格式转换器 |

### 5.2 插件清单示例

```json
{
  "id": "com.example.csv-viewer",
  "name": { "zh-CN": "CSV 表格查看器", "en": "CSV Table Viewer" },
  "version": "1.0.0",
  "panels": [
    { "id": "csv.table", "title": "表格", "for": ["file:.csv"], "mount": "preview" }
  ],
  "commands": [
    { "id": "csv.pivot", "title": "数据透视", "risk": "view" }
  ],
  "mcp": { "command": "node", "args": ["./server.js"] }
}
```

### 5.3 与 DSH 插件体系的关系

**不合并**（两套宿主、两套生命周期），但**互补**：
- DSH 插件（bundles/tools/skills/presets）→ 增强 **AI 能力**
- Weave 插件（MCP + 面板）→ 增强 **文件/浏览器/UI 能力**

一个 Weave MCP 插件可以同时被 DSH 和 Weave 使用（都是 MCP 客户端）。

---

## 6. 分阶段路线

### Phase 0 — 可行性验证（约 1 周）

| # | 验证项 | 方法 | 判定标准 |
|---|---|---|---|
| 0.1 | Electron `<webview>` 能否被 Playwright 附加 | 起 `<webview>` + `webContents.debugger.attach` | 能附加 → 网站窗格与采集器**真正同源**（最佳） |
| 0.2 | DSH 能否作为 MCP Server 被外部连接 | 检查 DSH 的 MCP server 能力（当前是 client，需确认 server 侧） | 能 → 方向二成立 |
| 0.3 | DSH Client 能否连 Weave 的 MCP Server | `ctx.mcpManager.register({transport:'stdio',command:...})` | 能 → 方向一成立 |
| 0.4 | storageState 同步：`<webview>` 登录 → Playwright 复用 | 实测 cookie 往返 | 能 → 网站窗格与采集器共享登录态 |
| 0.5 | 多窗格布局 + 状态持久化的技术选型 | 评估 `dnd-kit` / 自研 / dockkit 移植 | 有可行方案 |

> **0.1 是最高价值项**。若成立，则"网站窗格"和"采集器"是同一个 Chromium，用户在窗格里看到的页面就是 Agent 操作的页面，**接管体验完美**。若不成立，退路是 v0.2 的方案（两个浏览器 + storageState 同步）。

### Phase 1 — 文件管理器骨架（约 3 周）

- Electron 外壳 + React + 主题
- 导航树（驱动器/快速访问/工作区）
- 窗格网格：2 栏 + 分屏拖拽 + 每标签页独立布局
- 文件视图：详细信息/图标/列表；排序、列设置
- 地址栏（路径 + 面包屑）
- DSH `workspaceFiles` 接入（list/read/stat/search/changes）
- 悬停预览 + 右侧详情栏（Markdown/代码/图片/文本）
- 批量重命名（步骤 + 实时预览 + 撤销）
- 基础搜索（名称 + ripgrep 内容）

### Phase 2 — 内嵌网站窗格（约 2 周）

- 窗格内容类型抽象（FilePane / WebPane）
- WebPane：`<webview>` + 地址栏 + 前进/后退/刷新
- **"网站即虚拟目录"**：网站路径 = URL 路径，复用面包屑与历史
- `.url` 文件就地打开 / 拖入即打开 / 拖出生成 `.url`
- 快速访问混合文件夹与网站
- Playwright 采集器 + storageState 同步

### Phase 3 — DSH 助手面板（约 2 周）

- 底部可停靠可折叠的助手面板
- `AssistantProvider` 抽象 + `DshAssistantProvider`
- 会话流渲染：用户/助手消息、**工具调用卡片**、产物
- Weave MCP Server（文件域 + 浏览器域 + `run_action`）
- 六组权限门 + 确认对话框 + 撤销
- 会话产物 → 直接在 Weave 里打开

### Phase 4 — 融合深化（约 2 周）

- 爬取管道：抓取 → 落盘 → Agent 清洗 → 回写网页（双向闭环）
- 抽取规则文件化（`rules/*.json`，可 diff、可复用）
- 定时任务（DSH `schedule` 驱动每日巡检）
- 双栏对比扩展到"文件夹 vs 网站"
- 插件体系：MCP 能力插件 + 声明式面板插件

### Phase 5 — 打磨

- 性能：标签页按需渲染、虚拟列表、大目录分页
- 主题/无障碍/快捷键
- 设置与迁移

---

## 7. 风险与对策

| 风险 | 严重度 | 对策 |
|---|---|---|
| **`<webview>` 无法被 Playwright 附加** | 🔴 | Phase 0.1 优先验证；退路：独立 Chrome + storageState 同步（v0.2 已验证可行） |
| **DSH 作为 MCP Server 的能力** | 🔴 | Phase 0.2 验证。若 DSH 只有 client 侧，方向二退路：用 DSH 的 `api-remotes`（typertGateway）走自有协议，或把 DSH 助手跑在独立窗口用 IPC 联动 |
| **Electron 内存占用** | 🟡 | 标签页按需渲染；窗格虚拟化 |
| **Playwright 与 Electron Chromium 版本差异** | 🟡 | 采集用**系统 Chrome**（已实测 155），不与 Electron 内置 Chromium 混用 |
| **Cloudflare** | 🔴 | 持久化 profile + clearance 复用（**已实测**：headed 过挑战后 headless 复用有效；stealth 补丁无效） |
| **多窗格状态持久化复杂度** | 🟡 | 参考 Pulse 的 `SurfaceState` 模型：每个动作记录一条 history，序列可重放 |
| **权限门实现成本** | 🟡 | 抄 Pulse 的六组分级 + 动作表，风险类决定分组，**不重新设计** |
| **插件生态冷启动** | 🟢 | 首版只求 1–2 个示例插件，证明协议可行 |

---

## 8. 需要用户确认

1. **是否要 fork Pulse？** 我的判断是**不要**——它的 C++20/Direct2D 代码与我们的 AI+浏览器整合成本太高，且它的插件体系（同进程 DLL）正是我们要避开的。但它 Apache-2.0 开源，fork 改造是合法选项。**请确认。**

2. **"网站即虚拟目录"这个抽象你接受吗？** 它是让网站窗格复用全部文件夹机制的关键，但会让"文件夹"这个概念稍微抽象。

3. **Electron 接受吗？** 替代是 Tauri（省内存但开发成本高）或原生（成本极高）。

4. **首版优先做哪个？** 我的排序：Phase 1 文件管理器骨架 → Phase 3 DSH 面板 → Phase 2 网站窗格。但**网站窗格是你的核心诉求之一**，如果你更看重它，可以把 Phase 2 提前。

5. **DSH 的嵌入方式**：
   - (a) Weave 内嵌 DSH 的 Web GUI（iframe/webview）——最像"嵌入 DSH"，但受限于 DSH 的 URL 边界和会话归属
   - (b) Weave 自己实现会话 UI，通过 MCP 连 DSH——**控制力强**，工具卡片、产物联动都能定制
   - (c) 两者都要
   我倾向 (b)，但 (a) 见效快。

6. **采集器和网站窗格要不要合并？** 若 Phase 0.1 成立则天然合并；否则需要用户在两个浏览器间理解差异（需在 UI 上明确标注）。

---

## 附录 A：Pulse 关键事实索引（来源）

| 事实 | 来源 |
|---|---|
| C++20/Win32/Direct2D/DirectComposition；后台任务与独立进程承担 IO | `README.md` 技术栈段 |
| 多窗格、每标签页独立目录组合与布局、窗格可拖动 | `README.md` 把常用目录变成一张工作台 |
| 四种视图各自保留排序/分组/列设置 | `README.md` 视图随目录记忆 |
| 六组 MCP 权限分级与默认开关 | `docs/ai/mcp.md` 权限分组 |
| 12 个 MCP 工具（`get_context`/`list_folder`/`search`/`run_actions`/`undo_last`…） | `docs/ai/mcp.md` 工具表 |
| 动作表五入口共用（菜单/快捷键/命令面板/内置助手/MCP） | `docs/ai/actions.md` 开头 |
| 风险类 9 种（Read/View/Organize/Create/Move/System/External/Delete/PermanentDelete/UserOnly） | `docs/ai/actions.md` 风险类表 |
| 原生 SDK 预览号 3；同进程 DLL，非沙箱；崩溃会终止宿主 | `sdk/native/README.md` |
| `pulse.ui.model` 27 种通用控件；`pulse.ui.mount` 可挂到窗口/侧栏/工作区 | `sdk/native/README.md` |
| 声明式 JSON 命令路线已被删除 | 主路线图 P0.6 |
| 启动性能基线：678ms 首帧 / 99MB 工作集 | 主路线图 P3.3 |

## 附录 B：DSH 侧关键事实（已核实）

| 事实 | 核实方式 |
|---|---|
| `workspaceFiles`：read/readBytes/stat/list/search/changes | `cordis_inspect_query` |
| `browserUse`：官方 provider 槽，仅 `register()` | `cordis_inspect_query` |
| `mcpManager`：支持 `register(name, entry)` 动态注册 MCP server | `cordis_inspect_query` |
| MCP client 支持 stdio / streamable-http | `dsh-doc/references/mcp-bundle.md` |
| `sidebarRight` / `sidebarRightTabs`：标签页注册范式 | `dsh-client-ui-sidebar-right/README.md` |
| Browser 侧栏 Model Experience = None（模型不可见） | `dsh-client-ui-sidebar-browser/README.md` |
| DSH 客户端技术栈：React + TypeScript + Vite | `dsh-client-ui-*` 包结构 |

## 附录 C：本轮引用的外部资料

- [jimmgreen/pulse](https://github.com/jimmgreen/pulse) —— 参照物主体
- [Pulse 文档：ai-pack.md](https://github.com/jimmgreen/pulse/blob/main/docs/ai-pack.md) —— AI 增强包与 MCP 安装
- [Pulse 文档：ai/mcp.md](https://github.com/jimmgreen/pulse/blob/main/docs/ai/mcp.md) —— MCP 工具与权限分组
- [Pulse 文档：ai/actions.md](https://github.com/jimmgreen/pulse/blob/main/docs/ai/actions.md) —— 动作表与风险类
- [Pulse SDK：sdk/native/README.md](https://github.com/jimmgreen/pulse/blob/main/sdk/native/README.md) —— 原生插件 SDK
