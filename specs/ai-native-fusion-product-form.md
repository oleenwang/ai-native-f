# 产品形态规划：AI-Native 文件管理器 × 浏览器 × DSH 融合体

> **⚠️ 本文档已被 v0.3 取代。**
> 最新形态请看 **[weave-v0.3-pulse-based-design.md](weave-v0.3-pulse-based-design.md)**。
>
> 保留本文的原因：其中的**实测结论**（Playwright + 系统 Chrome、Cloudflare 策略、npm 安装路径）仍然有效且被 v0.3 沿用。
> 但**产品形态已改变**：v0.3 参照 [jimmgreen/pulse](https://github.com/jimmgreen/pulse)，把宿主从"DSH 侧栏插件"改为**自研桌面应用**，DSH 退居为 AI 引擎。

> 名称暂定 **Weave**（织合）
> 版本 v0.2 · 规划文档 · 2026-12-05
> 运行环境基准：DSH Desktop `@deepseek-ai/dsh-desktop-runtime` v0.2.2-rc.5（Windows）
> **主场景（v0.2 修正）：数据爬取**。浏览器是"数据采集器"，文件管理器是"数据仓库"，Agent 是"清洗与分析引擎"。

---

## 0. 结论先行

**不要从零造一个"融合体"。DSH 已经具备了这个产品 70% 的骨架**，剩余 30% 是一个自洽的、有明确扩展点的插件族。

具体地：

| 能力 | DSH 现状 | 结论 |
|---|---|---|
| 文件浏览/读取/搜索/监听 | ✅ `workspaceFiles` 服务完整（list/read/stat/search/changes） | **直接复用**，不重写 |
| 浏览器 UI（人看） | ✅ `dsh-client-ui-sidebar-browser`，iframe（Web）/ Electron `<webview>`（Desktop） | **复用**，作为"人眼 + 解 Cloudflare 的现场" |
| 侧栏多标签/分屏/浮窗 | ✅ `ctx.sidebarRight` + `ctx.sidebarRightTabs` + dockkit | **复用**，作为"骨架" |
| 文件预览 | ✅ `dsh-client-ui-sidebar-documentpreview` | **复用** |
| Agent 会话 | ✅ 完整（agent/teams/subagents/sessions/log） | **复用**，作为"大脑" |
| 工具注册 | ✅ `ctx.tools.register` | **复用**，作为"手" |
| **无头浏览器自动化** | ❌ **空白**（`browserUse` 服务是空的注册槽，无任何 provider） | **这是要造的核心** |
| **浏览器内容 → Agent 的回路** | ❌ **空白**（Browser 的 README 明写："Model Experience: None"） | **这是要造的第二核心** |
| **Playwright + 系统 Chrome** | ✅ **本机实测通过**（§1.2） | **直接用，不自研 CDP** |
| **Cloudflare 通过策略** | ✅ **本机实测确定**（§1.3） | **持久化 profile + clearance 复用** |

**一句话定位**：把 DSH 已有的浏览器标签页从"给人看的网页"升级为"给 Agent 用的采集器"，让抓下来的数据**直接落盘成为文件**，再由 Agent 用既有的文件工具清洗、分析、写回——**形成"网页 → 数据 → 文件 → 洞察 → 回写"的闭环**。

**v0.2 的关键判断**：用户真正要的是"**爬数据**"，不是"能点网页的 AI"。因此产品的主轴是**数据管道**，浏览器只是管道入口，文件是管道中间态，Agent 是处理引擎。这个转向让"文件管理器"从装饰变成了**必需品**——因为爬取的本质就是"把远端数据变成本地结构化文件，供后续反复使用"。

---

## 1. 核心洞察

### 1.0 DSH 里那个"浏览器"是死的

这是整个规划中最重要的发现，直接决定产品形态。

`dsh-client-ui-sidebar-browser` 的 README 里有一行决定性的话：

> ### Model Experience
> None, as Browser tabs are user-facing presentation state and register no tool, prompt section, or Session event.

也就是说：**今天 DSH 的浏览器对模型完全不可见**。模型不知道浏览器存在，无法导航、无法点击、无法读页面内容；页面里的东西也进不了 Agent 的上下文。浏览器是一个纯单向的"人看面板"。

而 `browserUse` 服务在 Host 侧是**已挂载但空置**的注册槽：

```ts
// Host 服务契约（已通过 cordis_inspect_query 核实）
browserUse.register(name: BrowserUseProviderName): () => Promise<void>
// "Reserve the sole provider slot until the contribution is disposed.
//  A second registration fails even when it repeats the current name."
```

这是 DSH 官方预留的**唯一浏览器 provider 插槽**。也就是说，DSH 的架构师早就规划了"让某个东西提供浏览器能力给 Agent"，只是这个 provider 还没被实现——**这正是我们要造的东西，而且它有官方接口可接**。

### 1.1 对照组：CUA（Computer Use）为什么不能直接用

DSH 另有 `computerUse` / `dsh-cua` 一套完整的"计算机使用"能力（应用发现、无障碍树、截图、点击、键盘）。它的能力上限比浏览器自动化更高，但有两个致命限制：

1. **仅 macOS**。`dsh-cua-bundle/cordis.patch.yml` 里写死了：
   ```yaml
   - id: cua
     name: '@deepseek-ai/dsh-experimental-cua-macos'
     disabled: !!js process.platform !== 'darwin'
   ```
   本机是 Windows → 该行**自动禁用**。

2. **语义不匹配**。CUA 是"操控任意桌面应用"（鼠标键盘 + 无障碍树 + 截图），本质是**像素级 GUI 代理**。而数据爬取要的是**DOM 级语义代理**（选择器、元素文本、表单值、网络请求）。用 CUA 做爬虫，等于用截图 OCR 去读 DOM——慢、脆、贵，且拿不到结构化数据。

> **结论**：CUA 是"桌面遥控器"，我们要造的是"数据采集义肢"。二者不冲突，但不应该混为一谈。

### 1.2 技术选型修正：Playwright（已实测通过）

原规划里"自己手写 CDP 客户端"是过度设计。**Playwright 已是社区标准方案，本机实测直接可用**：

| 验证项 | 结果 |
|---|---|
| npm registry 可达性 | ✅ `playwright-core@1.65.2`（5794 个版本） |
| 是否需要下载浏览器 | ❌ **不需要**——用 `executablePath` 指向系统 Chrome |
| 驱动系统 Chrome | ✅ `version=155.0.8059.80`，成功加载 `https://example.com` |
| 驱动系统 Edge | ✅ `version=114.0.1823.79`，可用（但 UA 过旧，建议不用） |

```
实测输出：
[chrome] OK title="Example Domain" version=155.0.8059.80
[edge]   OK title="Example Domain" version=114.0.1823.79
```

**选型结论**：
- 用 `playwright-core`（**不是** `playwright`）——不含浏览器下载器，体积 3.2MB
- `executablePath` 指向系统 Chrome 155
- 避开 `puppeteer-extra-plugin-stealth` / `rebrowser-patches`：它们修的是协议层泄露，而 Cloudflare 的主力判定是**风险评分**，补丁收益有限（见 §1.3 实测）

### 1.3 Cloudflare 实测：什么真的有用，什么没用

这是用户最关心的痛点，做了三组实测（目标 `nowsecure.nl` 是公认的 CF 挑战演示站）：

| 策略 | 结果 |
|---|---|
| plain headless | ❌ `challenge=true` |
| stealth 补丁（`--disable-blink-features=AutomationControlled` + `navigator.webdriver` 抹除 + 真实 UA/视口） | ❌ `challenge=true` |
| **headed + 持久化真实 profile** | ✅ **~2.5s 通过**，`cf_clearance` 已下发 |
| 持久化 profile + 全新 headless 实例 | ✅ `challenge=false`，`cf_clearance` 有效 |
| 全新 profile 目录 + `storageState` 重放 | ✅ `challenge=false`，`cf_clearance` 有效 |

```
--- launch 1: headed persistent profile ---
  cleared after ~2.5s title="nowsecure.nl" clearance=true
--- launch 2: fresh browser, same profile dir ---
  headless w/ persisted profile: challenge=false clearance=true
--- launch 3: fresh profile dir + storageState replay ---
  replay: challenge=false clearance=true
```

**这个结果推翻了一个常见误解**：社区大量教程（包括若干中文文章）宣称"加 stealth 补丁就能过 Cloudflare"。**实测不成立**。原因在 Cloudflare 的判定逻辑：

> Turnstile token 由 **Cloudflare 的风险引擎签发**，而不是由"点击复选框"这个动作产生。

补丁只能改变浏览器的**指纹**，改变不了 **IP 信誉 + 行为历史 + 指纹一致性**的风险评分。真正的解法是**让真实用户在真实浏览器上过一次挑战**，拿到 `cf_clearance` 后复用。

**因此 Weave 的浏览器架构必须是"持久化真实 Chrome profile"模型**，而不是"每次起一个干净的 headless"。这正好与产品形态契合——**用户看得见的浏览器**（headed、持久 profile）本身就是解 Cloudflare 的关键。

### 1.4 安装路径（环境限制与解法）

本机环境的两个坑，已实测绕过：

| 问题 | 原因 | 解法 |
|---|---|---|
| `pnpm add` 失败 | Windows 下 pnpm 自举符号链接 EPERM | 见下 |
| `npm` CLI 不存在 | 打包运行时只带 pnpm，不带 npm | 直接拉 tarball 解包 |
| PowerShell `Invoke-WebRequest` 访问 npm 失败 | PowerShell TLS 栈与 Node 不同 | **改用 Node 的 `https`**（正常可达） |

**实测可行的安装方式**（零依赖、零符号链接）：

```js
// 直接下载 npm tarball 并解包，跳过 npm/pnpm 的 shim 与 symlink
const meta = await get(`https://registry.npmjs.org/${name}`)
const tgz  = await get(meta.versions[v].dist.tarball)
execFileSync('tar', ['-xzf', tgz, '-C', target, '--strip-components=1'])
```

实测：`playwright-core@1.65.2` → 下载 3,232,971 bytes → 解包成功 → 可 `require` 并驱动 Chrome。

> 这也顺带解决了 DSH 插件的依赖问题：**插件不依赖 pnpm 安装**，只需把 `playwright-core` 与系统 Chrome 路径写进 `Config`。

---

## 2. 产品形态定义（主场景：爬取数据）

### 2.1 一句话

> **Weave = 一个把"文件"和"网页"折叠成同一种工作对象、并让 Agent 直接在其中操作的应用。**

### 2.2 三种"文件"

融合体真正的设计难点在这里：文件管理器里的"文件"、浏览器里的"文件"、Agent 眼里的"文件"，是三个不同的东西。产品必须先统一它们。

| 概念 | 定义 | 存储 | 谁访问 |
|---|---|---|---|
| **工作区文件 (Workspace File)** | 磁盘上真实的文件 | 真实磁盘 | 人 + Agent（`workspaceFiles`） |
| **抓取产物 (Artifact)** | 从网页抓下来的 DOM/截图/网络响应，落盘为真实文件 | 真实磁盘 | 人 + Agent |
| **引用 (Reference)** | 指向以上两者的一个轻量指针（URL / 文件路径 + 元数据） | 会话状态 | 浏览器面板 + Agent 工具入参 |

**统一的关键设计**：网页内容**必须落盘成为真实文件**，而不是停留在内存里。

理由有三：
1. Agent 的所有产出都走文件系统（`workspaceFiles`），落盘后 Agent 才能用既有的 `read`/`grep`/`glob` 工具直接处理，无需新造一套读取工具；
2. 落盘的抓取产物可被 `workspaceChanges` 记录，用户的文件管理器能实时看到"网页变成了我的文件"，这是融合体感最强的瞬间；
3. 可审计、可复用、可版本控制——抓取一份文档后即成为一等公民资料。

### 2.3 主场景：数据管道（v0.2 核心）

用户要的是"**爬数据**"。所以产品的主轴是一条**四段管道**，而不是三个并列的视图：

```
   (1) 采集             (2) 落地             (3) 处理             (4) 回写
+---------------+   +---------------+   +---------------+   +---------------+
| 浏览器        |-->| 文件系统      |-->| Agent         |-->| 文件系统      |
| (Playwright   |   | (结构化)      |   | (清洗/分析)   |   | (成果物)      |
|  + clearance) |   | JSON / CSV    |   |               |   | 报告 / 回写   |
+---------------+   +---------------+   +---------------+   +---------------+
      ^                                                          |
      +------------------------- 可重复执行 -----------------------+
```

**每一段都必须落到真实文件上**，这是融合体的价值所在：

| 段 | 产物 | 落盘格式 | 谁再消费 |
|---|---|---|---|
| (1) 采集 | 原始页面 | `raw/<domain>/<date>/<slug>.html` + `.json` | 可复查、可重放 |
| (2) 落地 | 结构化数据 | `data/<project>/<dataset>.jsonl` / `.csv` | Agent 用现成 `read`/`grep`/`glob` |
| (3) 处理 | 分析结果 | `out/<project>/<report>.md` | 人阅读、Agent 再加工 |
| (4) 回写 | 变更 | 目标文件 / 表单 / API | **闭环**（用户明确要求双向） |

**(4) 回写为什么是刚需**：爬取往往不是终点——你要把清洗后的数据填回某个后台系统、更新一个表格、或重新提交某个表单。这正是"浏览器 + 文件 + AI"三者交汇的地方：

- **读**：Agent 读本地文件 -> 决定要写什么
- **写**：Agent 用浏览器把内容填进网页表单并提交
- **落地**：网页操作结果再落盘，形成审计记录

> 这条链路是**普通爬虫做不到**的：爬虫只做 (1)(2)，AI 工具只做 (3)，表单自动化只做 (4)。**只有融合体把三段接在一起，并且中间态始终是可读的文件**。

### 2.4 三种视图，同一内核

融合体不是"三个 app 拼在一起"，而是**同一个内核的三种投影**：

```
                    ┌─────────────────────────┐
                    │   Session (Agent 上下文)  │
                    │   = 唯一的真相来源        │
                    └───────────┬─────────────┘
                                │ 同一批对象的不同投影
          ┌─────────────────────┼─────────────────────┐
          ▼                     ▼                     ▼
   ┌─────────────┐      ┌─────────────┐      ┌─────────────┐
   │ 文件视图    │      │ 浏览器视图  │      │ Agent 视图  │
   │ (人操作)    │      │ (人+Agent)  │      │ (Agent 驱动) │
   └─────────────┘      └─────────────┘      └─────────────┘
          │                     │                     │
          └──────── 共享 Sidebar 标签页轨道 ──────────┘
```

- **文件视图**：复用 `workspaceFiles` + `sidebar.files.navigator` 工厂，已存在。
- **浏览器视图**：复用 `dsh-client-ui-sidebar-browser`，已存在。
- **Agent 视图**：**新增**。这是融合的兑现点——Agent 不再只是"在聊天框里指挥"，而是**直接驱动那个浏览器标签页**，人看到的就是 Agent 在操作。

### 2.5 交互模型：可见的 Agent（Embodied Agent）

这是 AI-Native 的真正含义，也是和"给传统文件管理器加个 AI 按钮"的根本区别。

```
传统做法：              Weave 做法：
┌──────────┐           ┌──────────┬──────────────┐
│ 聊天框    │           │ 聊天框    │ 浏览器标签页   │
│          │  看不见    │          │  ← Agent 在点击  │
│ [回答]    │           │ [过程]    │  ← 实时可见    │
└──────────┘           └──────────┴──────────────┘
  Agent 动作不可见         Agent 动作 = 用户可见的界面状态
```

**Agent 的每一次导航、点击、输入，在浏览器面板里实时发生。** 人可以随时：
- 看到 Agent 当前在哪个页面、卡在哪一步
- **随时接管**（点回地址栏输入、或直接操作页面），Agent 察觉后让出控制权
- 看完接管后交还，Agent 从断点继续

这就复用了 DSH 已有的一个成熟范式——**持久终端（Persistent Terminals）**。那个插件的描述是："给你可以旁观、也可以直接键入接管的终端"。Weave 把这个范式**从终端推广到浏览器**，这是产品设计上的一致性来源，也是可解释性的解决方案。

**在爬取场景下，接管还有一个特别价值**：**用户手工过一次 Cloudflare 挑战，就等于给整条管道发放了通行证**（见 §1.3 实测）。"接管"不只是可用性功能，而是**反爬的准入机制**。

---

## 3. 架构设计

### 3.1 插件族总览

```
@local/dsh-weave-core              Host: 会话状态、引用表、投影、工具注册
@local/dsh-weave-browser-provider  Host: Playwright provider（注册进 ctx.browserUse）
@local/dsh-weave-agent-browser     Host: 把 provider 能力暴露为 Agent 工具
@local/dsh-weave-panel             Client: 浏览器面板的"Agent 驱动"可视化层
@local/dsh-weave-files             Client: 文件视图增强（抓取产物落地、联动）
```

### 3.2 分层与 DSH 原语的对应

| 层 | DSH 原语 | 用法 |
|---|---|---|
| 状态 | `ctx.sessionProjections` | 纯函数 fold session events；不可变；`view()` 同引用抑制重发布 |
| 工具 | `ctx.tools.register` + `ctx.tools.guard` | 注册 `browser_*` 工具；guard 做"仅允许访问已授权域" |
| 权限 | `ctx.approval.request` / `ctx.authorization.begin` | 首次访问某域名 / 提交表单 / 支付前，向用户要授权 |
| 提示词 | `ctx.systemPrompt.section()` | 注入浏览器操作指令（当前 tab、可用动作、坐标约定） |
| 注入 | `agent.inject()` | Agent 感知到"用户在面板里接管了"，把控制权交还 |
| UI | `ctx.sidebarRightTabs.register` + `ctx.slots.register` | 注册 Weave 标签页类型 |
| 文件 | `ctx.workspaceFiles` | 列表、读取、搜索、监听变更 |
| 工具视图 | `tool.call.toolview` slot | 浏览器工具调用在会话流里渲染成可交互的卡片 |
| 事件 | `agent/created`、`agent/created` 等 | per-agent 行为的注册时机 |

### 3.3 浏览器 provider（核心工程）

**技术选型：`playwright-core` + 系统 Chrome，持久化 profile。**（已实测，见 §1.2 / §1.3）

```
+-------------------------------------------------------+
|  Host: @local/dsh-weave-browser-provider               |
|                                                        |
|  ctx.browserUse.register('weave')  <-- 官方唯一槽        |
|         |                                              |
|         +- BrowserManager (持久化, 长生命周期)          |
|         |   launchPersistentContext(userDataDir)       |
|         |   <- profile 复用 cf_clearance 等所有 cookie    |
|         |   <- headed / headless 两种模式可切换          |
|         |                                              |
|         +- ContextPool                                 |
|         |   每站点一个 context（cookie 隔离）            |
|         |   storageState 导出/导入（跨进程复用 clearance）|
|         |                                              |
|         +- Capture 管道                                |
|         |   DOM 抽取 -> 结构化 JSON -> 落盘              |
|         |   表格 -> CSV；列表 -> JSONL；正文 -> Markdown    |
|         |                                              |
|         +- ChallengeDetector                           |
|         |   检测 CF/Turnstile/登录墙 -> 触发人工接管      |
|         |                                              |
|         +- DomainPolicy                                |
|             域名白名单 + 速率限制 + 授权记录             |
+-------------------------------------------------------+
```

**关键：持久化 profile 是 Cloudflare 的核心解法**（§1.3 实测）。因此 provider 的浏览器实例必须**跨工具调用存活**，不能每次调用都起一个干净 headless。生命周期由 `ctx.effect` 拥有，disposer 负责关闭。

**Provider 必须遵守的契约**（来自 DSH 文档原文）：

> "Providers must stop their tools and await owned work before releasing this registration."

所以 provider 的 disposer 必须：停止接受新调用 -> 等待在途调用结束 -> 关闭 context/browser -> 保存 storageState -> 最后释放注册槽。

### 3.4 工具面设计（Agent 的"手"）

工具面按**爬取管道**重新组织，四组对应四段管道：

```
# --- (1) 采集 ---
browser.open(url)              -> 新建/复用 tab；返回 tabId + title + url
browser.fetch(url, opts?)      -> 一站式抓取：导航 + 等待 + 结构化抽取（最常用）
browser.wait_for(sel|text, timeout)
browser.scroll(direction|amount)   -> 翻页/懒加载
browser.list_tabs() / browser.select_tab(tabId) / browser.close_tab(tabId)

# --- (2) 落地 ---
browser.extract(selector, schema?)  -> 按选择器+结构定义抽取，产出结构化 JSON
browser.save(tabId?, as?)            -> 当前页存为工作区真实文件
browser.to_table(selector)          -> 表格元素 -> CSV
browser.network_log(filter?)        -> 抓到的请求/响应摘要（XHR/JSON API 直取）

# --- (3) 读取与推理（对 Agent 的语义视图） ---
browser.read_page(tabId?)      -> 结构化快照：标题、URL、正文文本、可交互元素清单
browser.query(selector)        -> 定位元素，返回紧凑描述（tag/text/attrs/rect）
browser.get_text(selector)     -> 元素文本
browser.get_html(selector?)    -> 片段 HTML

# --- (4) 回写 ---
browser.click(selector | coords)
browser.type(selector, text)
browser.select_option(selector, value)
browser.press_key(key)
browser.fill_form(fields)      -> 批量填表（回写场景的主入口）
browser.submit(selector?)      -> 提交表单（需授权，见 §4.3）

# --- 反爬辅助 ---
browser.solve_challenge()      -> 探测 CF 挑战状态；需要人工时请求接管
browser.status()               -> 当前 tab 的 URL/标题/挑战状态/cookie 概况
```

**`browser.fetch` 是最该被 Agent 优先使用的工具**。它把"导航 + 等待渲染 + 抽取"三步合成一步，返回结构化 JSON，避免 Agent 在"读原始 DOM"上烧掉大量 token。这直接对应"爬数据"的主诉求。

**`browser.read_page` 是最关键的一个工具**。它必须返回**压缩后的语义快照**而非原始 HTML：
- 只保留可见文本 + 交互元素（可点击/可输入）清单
- 元素用短序号引用（`[3] <button> "Submit"`），Agent 后续用序号操作
- 剔除脚本、样式、隐藏元素、追踪像素

原因：原始 DOM 轻易就是几万 token，会瞬间炸掉上下文。**语义快照 + 序号引用**能让 Agent 像人一样"看页面再点"，同时把单页成本控制在千级 token。

### 3.5 与人类浏览器的同源问题（v0.2 重新定位）

原规划里这是最难的问题。**但实测 Cloudflare 之后，优先级完全反转了**：

Cloudflare 的通过条件不是"人和 Agent 共享同一个页面"，而是"**一个带真实 clearance cookie 的持久化 Chrome profile**"（§1.3）。因此：

| 载体 | 角色 | 是否需要与 Agent 同源 |
|---|---|---|
| **Weave 的持久化 Chrome（Playwright）** | **采集引擎** + clearance 持有者 | 否——它自己就是浏览器 |
| **DSH 侧栏 Browser（webview/iframe）** | **观察窗 + 人工接管窗** | 部分需要 |

**修正后的架构**：

```
+------------------+      +------------------+      +------------------+
|  Agent           |      |  Weave Chrome    |      |  DSH 侧栏 Browser  |
|  (Playwright     |----->|  持久化 profile  |----->|  (webview/iframe) |
|   驱动采集)      |      |  clearance 所在  |      |  人工观察/接管     |
+------------------+      +------------------+      +------------------+
         |                          |                          |
         |  同一 userDataDir /       |  同一站点、同一 cookie    |
         |  storageState             |                          |
         +--------------------------+--------------------------+
```

**两套浏览器的关系**：Weave Chrome 是**干活的那个**，DSH 侧栏是**看的那个**。它们共享 cookie（通过 `storageState`），但不共享进程。

这样设计的好处：
1. **不需要验证 `<webview>` 能否附加 CDP**（原 Phase 0 的最高风险项）——这条风险被消除了
2. **Cloudflare 路径简单**：人工接管发生在 Weave Chrome 里（headed 模式弹出真实窗口），过一次 challenge 即得 clearance
3. **DSH 侧栏仍有用**：作为观察窗 + 登录窗 + 预览窗（用户手动登录某站点时，在这里登录，然后把 cookie 导入 Weave profile）

**代价**：人和 Agent 看的不是同一个页面（Agent 在 Weave Chrome 里操作，用户在侧栏看）。缓解手段：
- Weave Chrome 以 **headed 模式**运行时，弹出的是**真实可见的 Chrome 窗口**——用户可以直接看到 Agent 在操作那个窗口
- 侧栏 Browser 提供"同步预览"：把 Weave Chrome 当前页面的 URL/标题/截图同步到侧栏（点击回放）
- 侧栏 Browser 作为**登录辅助**：用户在此登录站点 → 导出 cookie → 导入 Weave profile

> **这是本规划 v0.2 的最大简化**：不再赌"能否让 Agent 操作 DSH 面板里那个 webview"，而是**让 Weave 自己持有一个真 Chrome**。风险从"架构性不确定"降级为"工程实现"。

### 3.6 "引用"模型

Agent 的输入不只有文本，还有"指向某个东西的指针"。定义一个统一的引用类型：

```ts
type WeaveRef =
  | { kind: 'file';    path: string; line?: number }
  | { kind: 'page';    tabId: string; url: string; title: string }
  | { kind: 'selector'; tabId: string; selector: string; text?: string }
  | { kind: 'artifact'; path: string; kind: 'dom' | 'screenshot' | 'network' }
  | { kind: 'dataset'; path: string; rows: number; schema?: string }
```

所有 Weave 工具接受 `WeaveRef` 作为参数，Agent 可以在会话中互相传递指向。这让"让 Agent 把这个页面存下来，然后对比另一个页面"这类复合操作成为可能。

---

## 4. AI-Native 的具体含义（避免空话）

"AI-Native"如果不落到机制上就是营销词。这里明确五条**可验收**的设计承诺：

### 4.1 承诺一：Agent 的动作是界面的一等公民

- Agent 的每次导航/点击，在 Weave Chrome（headed 模式）或浏览器面板实时可见（§2.5）
- 工具调用在会话流里渲染为**可交互卡片**（`tool.call.toolview`），而非 JSON 文本
- 用户可从卡片直接"在这里接管"

### 4.2 承诺二：网页产出即一等文件（爬取的落点）

- `browser.save()` / `browser.to_table()` 落盘为真实文件，出现在用户自己的文件视图里
- 落盘事件通过 `workspaceFiles.changes` 推送，用户看到文件树实时更新
- 文件走 DSH 现成的 `read`/`grep`/`glob` 工具——Agent 零额外学习成本
- **反向也成立**：Agent 用现成文件工具读本地数据，再喂给 `browser.fill_form()` 回写网页

### 4.3 承诺三：授权是细粒度、可撤销、可审计的

分级授权模型：

| 级别 | 范围 | 触发 |
|---|---|---|
| L0 只读公开页 | 无凭证、无表单 | 默认 |
| L1 携带登录态 | 已授权域名的 cookie | 用户授权该域名 |
| L2 提交表单 | 写操作 | 每次询问（复用 `ctx.approval`） |
| L3 支付/不可逆 | 资金、删除、发布 | 强制人工确认，带上下文摘要 |

所有授权落 `storageDomain` 持久化，可审计、可撤销。**绝不做静默支付。**

> 爬取场景的特殊约束：**L2/L3 的"提交"必须能区分"爬取副作用"和"用户意图"**。爬取一个页面常常会自动触发站点的 POST（埋点、prefetch），这类必须归为 L0，不弹审批。

### 4.4 承诺四：Agent 的上下文是"剪裁过的世界"

Agent 不该收到整个网页，也不该每步都重新扫 DOM。设计一个**增量页面上下文**：

- 首次进入页面 → 完整语义快照
- 后续动作 → 只返回"变化了什么"（哪个元素状态变了、是否发生导航、新的网络响应）
- Agent 显式请求时才重新读全页

这把长任务的上下文增长从 O(页面数 × 页面大小) 降到 O(页面数 + 最终内容)。

### 4.5 承诺五：管道可重放（爬虫的核心刚需）

爬取不是一次性动作——站点会变、分页会变、失败要重试。因此：

- **每次抓取都是一条 session event 记录**（URL、参数、抽取规则、落盘路径、时间戳）
- 失败的抓取可以**只重跑失败的那一条**，不重跑整批
- 抽取规则（选择器/schema）存成工作区里的**声明式文件**（如 `rules/example.json`），可版本化、可 diff、可由 Agent 修改后重跑
- 这让"爬虫脚本"从代码变成**数据**，这才是 AI-Native 的爬取：Agent 读页面 → 推断规则 → 写成规则文件 → 规则可复用

> 这条是爬虫与 Agent 的真正结合点。传统爬虫的规则硬编码在代码里，每次站点改版都要改代码；Weave 里规则是文件，Agent 能读、能写、能 diff 给你看。

---

## 5. 分阶段路线（v0.2：双向 + 爬取）

### Phase 0 — 技术验证（大部分已完成 ✅）

**v0.1 遗留的 4 项验证，3 项已在本轮实测完成：**

| # | 验证项 | 状态 | 结论 |
|---|---|---|---|
| 1 | Playwright 能否驱动系统 Chrome | ✅ **已验证** | `playwright-core@1.65.2` + `executablePath` -> Chrome 155 可用，**无需下载浏览器** |
| 2 | Cloudflare 到底怎么过 | ✅ **已验证** | **stealth 补丁无效**；持久化 profile + `cf_clearance` 复用有效 |
| 3 | npm 安装路径 | ✅ **已验证** | pnpm/npm 均不可用（symlink EPERM / 无 npm CLI）；**直解 tarball 可行** |
| 4 | `<webview>` 能否附加 CDP | ⛔ **已取消** | §3.5 重新定位后不再需要——风险消除 |

**剩余待验证（Phase 1 第一天做）：**

1. **`ctx.browserUse.register()` 的 provider 契约细节**
   - 该服务只有 `register` 一个方法；工具如何挂载、provider 名称如何影响工具命名空间
   - 读 `dsh-computer-use`/`dsh-cua` 的 provider 实现作为范式
2. **`tool.call.toolview` slot 的 props 契约**（用于渲染可交互的浏览器卡片）
3. **DSH 插件内加载 `playwright-core` 的可行性**
   - 插件在 `$DSH_PROFILE_DIR` 下运行；需确认 tarball 解包到插件目录后能 `require`
   - 或者：把 playwright-core 放到工作区，由插件按路径加载

### Phase 1 — 垂直切片（MVP）：**双向都打通**

用户明确要求"同时做"，所以 MVP 必须包含**读**和**写**两条链路，但各自只做最简形式。

**链路 A（爬取：网页 -> 文件）**
```
用户："抓取 example.com 的套餐列表，存成 csv"

→ Agent 调用 browser.fetch(url)
→ Agent 调用 browser.extract(selector, schema)  或 browser.to_table(selector)
→ Agent 调用 browser.save(as='csv')  → data/example.com/plans.csv
→ 文件出现在用户文件视图（workspaceFiles 实时可见）
```

**链路 B（回写：文件 -> 网页）**
```
用户："把 plans.csv 里新增的那一行，填到后台的套餐表单里"

→ Agent 读本地 csv（现成的 read 工具）
→ Agent 调用 browser.open(admin后台) + browser.fill_form(fields)
→ Agent 调用 browser.submit()   → 触发授权确认
→ Agent 调用 browser.save(as='log')  → out/submit-log.json（审计记录）
```

包含：
- `@local/dsh-weave-core`（最小：引用表 + 投影）
- `@local/dsh-weave-browser-provider`（Playwright + 持久化 profile + 语义快照 + 抽取）
- 工具注册 + 系统提示词注入
- `browser.save` 落盘 + 审计日志

**不做**：侧栏镜像 UI、精细授权分级、多标签管理、并发抓取。

### Phase 2 — 反爬与接管闭环

- headed 模式弹出真实 Chrome 窗口，人工过 Cloudflare challenge -> clearance 落库
- `browser.solve_challenge()`：探测挑战状态，必要时请求人工接管
- `storageState` 跨进程复用；per-domain context 隔离
- 侧栏 Browser 作为**登录辅助**：用户在此登录 -> 导出 cookie -> 导入 Weave profile

### Phase 3 — 融合体感

- 文件视图与浏览器视图联动（选中文件 -> Agent 可直接引用）
- 面板可视化：Agent 正在操作哪个 tab、当前步骤、已落盘多少条
- 抓取产物管理：产物列表、重新抓取、对比、结构化预览

### Phase 4 — 授权与高风险动作

- L0–L3 授权模型（§4.3）
- 审批卡片（复用 `ctx.approval` + Action Cards）
- 审计日志与回放

### Phase 5 — 规模化

- 子 agent 并发抓取（Agent Teams）
- 定时任务（`ctx.schedule`）：每日巡检某页面变化并 diff
- 工作流编排（`workflowEngine`）：定义"站点 -> 抽取规则 -> 落盘路径"的管道

---

## 6. 关键风险与对策（v0.2 更新）

| 风险 | 严重度 | 对策 | 状态 |
|---|---|---|---|
| **网页反自动化**（Cloudflare） | 🔴 高 | **持久化 profile + clearance 复用**；headed 人工过一次；stealth 补丁无效（已实测） | ✅ 已有可行解 |
| **DC IP 被判高风险** | 🔴 高 | clearance 与 IP 绑定；换 IP 需重新过挑战 | ⚠️ 需在配置中显式提示 |
| **上下文爆炸** | 🟡 中 | 语义快照 + 序号引用 + 增量上下文；`toolResultPruner` 可借用 | 设计已定 |
| **安全边界模糊**（Agent 在用户账号下回写） | 🔴 高 | 域名白名单 + 分级授权 + 提交/支付强制确认（§4.3） | 设计已定 |
| **`<webview>` 无法附加 CDP** | ⛔ | **已取消该依赖**（§3.5 重新定位） | ✅ 风险消除 |
| **插件工程复杂度** | 🟡 中 | 严格遵循 `practices.md`：`ctx.effect` 持有注册；状态用投影；UI 用 slot | — |
| **ASAR/依赖安装** | 🟡 中 | 直解 npm tarball（已验证）；不依赖 pnpm/npm CLI | ✅ 已有可行解 |
| **浏览器进程沙箱限制** | 🟡 中 | 实测：`spawn EPERM` 需 `danger-full-access`；**生产环境 DSH 自身不受此限** | ⚠️ 需确认 profile 权限 |
| **Web 端与 Desktop 端能力不对等** | 🟡 中 | 明确降级策略并写进插件 README，不假装一致 | — |
| **安全边界模糊**（Agent 在用户账号下操作） | 🔴 高 | 域名白名单 + 分级授权 + 支付强制确认（§4.3）；域隔离的独立 Chrome profile |
| **插件工程复杂度** | 🟡 中 | 严格遵循 `practices.md`：注册一律放 `ctx.effect`；状态用 `sessionProjections`；UI 用 slot 不写 DOM |

---

## 7. 与 DSH 哲学的契合

这个产品不是"给 DSH 贴皮"，而是延续 DSH 已有的设计判断：

1. **Session log 是唯一真相来源** —— 浏览器操作、授权决策、抓取产物全部走 session events；Agent 行为可回放、可 fork。
2. **框架驱动，插件计算** —— 用 `sessionProjections` 派生状态，不自己扫事件；用 slot 渲染，不自己操作 DOM。
3. **用最弱的机制** —— 工具用 `tools.register`（不是改 prompt 源码）；状态用投影（不是自己存）；UI 用 slot（不是 overlay 注入）。
4. **人机同源** —— DSH 已有"持久终端：可旁观、可接管"的成熟范式，Weave 把它推广到浏览器，这是同一种人机关系的延伸，不是新发明。
5. **插件 UI 就是 DSH UI** —— 主题 token（`--dsw-alias-*`）、locale 服务、宿主控件规范，全部遵守。
6. **不重造轮子，但要有判断** —— 浏览器自动化直接用 Playwright（社区标准方案），不手写 CDP 客户端；但**关于"什么能过 Cloudflare"要有自己的实测结论**，而不是照抄社区教程（本次实测就推翻了社区常见说法）。

---

## 8. 待确认的决策点（v0.2 更新）

**已由用户拍板：**

- 技术选型 -> **Playwright**（已实测）
- 主场景 -> **数据爬取**为主
- 范围 -> **双向同时做**（读 + 写）

**仍需用户拍板：**

1. **目标站点**：有具体要爬的站点吗？不同站点的反爬强度、是否需要登录、分页方式差异很大。**这直接决定抽取工具（选择器 vs JSON API vs 表格）的优先级。**
2. **数据规模与频率**：一次性抓取，还是持续/定时抓取？后者需要考虑增量、去重、变更检测。
3. **是否需要登录态**：如果要爬需要登录的站点，账号体系怎么管（Weave profile 独立于你的日常 Chrome，还是共用）？
4. **回写目标的形态**：回写是"填网页表单"（有 UI），还是"调 API"（无 UI）？如果是 API，很多场景下用 `fetch` 就够，不需要浏览器——**这会大幅简化链路**。
5. **浏览器载体**：复用 DSH 现有 sidebar browser tab，还是新开 Weave 专属标签页类型（后者更干净，前者更省事）？
6. **多用户/多 profile**：抓取产物的 cookie 是否需要跨会话共享？还是每个 Session 独立 profile？

> **第 4 点值得先想清楚**：如果回写主要是 API，"浏览器 + 文件 + AI"的价值会打折，因为 Agent 已经有 `web_fetch` 能力。**浏览器的不可替代性在于：需要 JS 渲染、需要登录态、需要绕过反爬、或需要填网页表单。** 建议在实现前先确认这条边界。

---

## 附录 A：已核实的 DSH 事实（来源）

| 事实 | 核实方式 |
|---|---|
| DSH 版本 0.2.2-rc.5，profile=desktop | `package.json` / `$env:DSH_*` |
| `workspaceFiles` 服务：read/readBytes/stat/list/search/changes | `cordis_inspect_query` Host Service |
| `browserUse` 服务：仅 `register()` 单方法，官方 provider 槽 | `cordis_inspect_query` Host Service |
| `computerUse` 服务：仅 `register()`，单 provider 槽 | `cordis_inspect_query` Host Service |
| `ctx.sidebarRight` / `ctx.sidebarRightTabs` 完整 API | `dsh-client-ui-sidebar-right/README.md` |
| Browser 侧栏已存在，iframe(Web)/webview(Desktop) | `dsh-client-ui-sidebar-browser/README.md` |
| **Browser 的 Model Experience = None** | 同上，"Model Experience" 章节原文 |
| CUA 仅 macOS（`process.platform !== 'darwin'` 即禁用） | `dsh-cua-bundle/cordis.patch.yml` |
| 宿主已装 Chrome 与 Edge | PowerShell `Test-Path` |
| 232 个已挂载插件；`ui-sidebar-browser` 已启用 | `plugin_manager list_plugins` |

## 附录 A2：本轮实测结论（本机，2026-12-05）

| 实测项 | 结果 |
|---|---|
| npm registry（Node https） | 可达，`playwright-core` latest=1.65.2，5794 版本 |
| npm registry（PowerShell IWR） | 失败（TLS 栈差异）——**用 Node 而非 PowerShell** |
| pnpm install | 失败：symlink EPERM（Windows 沙箱）+ pnpm 自举 shim 失效 |
| npm CLI | 打包运行时不含 npm |
| **直解 npm tarball** | **可行**（3,232,971 bytes 解包成功） |
| **Playwright 驱动系统 Chrome** | **Chrome 155.0.8059.80**，加载 example.com 成功 |
| Playwright 驱动系统 Edge | 可用，但版本过旧（114），**不建议** |
| **CF: plain headless** | challenge=true（被拦） |
| **CF: stealth 补丁 headless** | challenge=true（被拦） |
| **CF: headed 持久化 profile** | **约 2.5s 通过**，下发 cf_clearance |
| **CF: 持久化 profile -> 全新 headless** | challenge=false |
| **CF: 全新 profile + storageState 重放** | challenge=false |
| 沙箱内启动浏览器 | `spawn EPERM`，需 danger-full-access |

**结论一句话**：**stealth 补丁打不穿 Cloudflare，但"真实 Chrome profile + 一次人工挑战 + clearance 复用"可以。** 社区教程普遍高估了补丁的作用。

## 附录 B：关键扩展点速查

```
Host 服务：workspaceFiles / browserUse / computerUse / tools / approval /
          authorization / sessions / agentPresets / subagents / agentTeams /
          schedule / workspaceChanges / systemPrompt / storageDomain

Client slot：sidebar.right.pane.tab（标签页正文，key = 定义的 id）
             tool.call.toolview（工具卡片）
             conversation.chat.node（会话行）
             contextMenu.content / sidebar.right.tab.menu.item
             settings.section（设置页）

Agent 事件：agent/created / agent-preset/selected / agent/assistant-stream
```

## 附录 C：参考实现路径

```
D:\deepseek\resources\app.asar\dsh\node_modules\@deepseek-ai\
  dsh-client-ui-sidebar-browser\        <- Browser 载体，Phase 2 需读 src/
  dsh-client-ui-sidebar-right\          <- 标签页注册范式
  dsh-client-ui-sidebar-files\          <- 文件视图范式
  dsh-api-workspace-files\              <- 文件服务范式
  dsh-cua\ / dsh-computer-use\          <- provider 注册范式（工具如何挂载）
  dsh-client-ui-layout\                 <- 面板/布局
```

## 附录 D：实测脚本（本轮产出，可复用）

```
tmp/net-check.js      <- npm registry 可达性 + 版本查询
tmp/fetch-pkg.js      <- 直解 npm tarball（绕过 pnpm/npm）
tmp/pwtest/probe.js   <- Playwright 驱动系统 Chrome/Edge
tmp/pwtest/cf-probe.js    <- CF 三策略对比
tmp/pwtest/cf-persist.js  <- CF 持久化 profile + clearance 复用验证
```

> 注：`app.asar` 内的文件无法用普通 shell 工具读取，需用 `ELECTRON_RUN_AS_NODE=1` + `DSH_NODE_EXECUTABLE` 的 ASAR-aware 运行时访问。
