# Weave 产品原型规格 v0.1

> 状态：实现依据（prototype implementation contract）
> 2026-12-05 · 配套文档：`weave-v0.3-pulse-based-design.md`

---

## 1. 原型目标

本原型的任务**不是**做完整产品，而是验证三件最关键的事：

1. **"网站即虚拟目录"是否成立** —— 网站窗格能否与文件窗格真正平级，让同一套面包屑/历史/收藏机制同时服务两者。
2. **"文件 + 网站 + AI 三者同屏"的布局是否可行** —— 一个屏幕内同时有导航树、文件窗格、网站窗格、DSH 助手面板，且不拥挤。
3. **动作表模型是否够用** —— 人和 AI 走同一套动作注册表，是否真的不会出现能力割裂。

原型用**真实可交互的 HTML/CSS/JS**（React + Vite）实现，数据用**内置 mock 目录树 + 内嵌 iframe**。

### 1.1 明确不做

| 不做 | 原因 |
|---|---|
| Electron 主进程 | 原型阶段不需要窗口管理；Electron 接入是 Phase 1 |
| 真实文件系统 | 用 mock 目录树；真实 FS 走 DSH `workspaceFiles`（Phase 1） |
| 真实 Playwright 采集 | Phase 2；原型用 iframe 展示"网站窗格"形态 |
| 真实 DSH 会话 | 用模拟的会话流展示交互形态 |
| 拼音搜索/索引/标签 | Pulse 有而我们不需要 |

---

## 2. 窗口布局

### 2.1 总体结构

```
┌──────────────────────────────────────────────────────────────────────┐
│ 标题栏:  [Tab1] [Tab2] [+]        工作区: 素材 ▾                      │  40px
├────────────┬──────────────────────────────────┬──────────────────────┤
│            │  ┌────────────────┬────────────┐  │                      │
│  导航树     │  │  窗格 A        │  窗格 B    │  │  详情 / 预览         │
│            │  │                │            │  │                      │
│ ▸ 快速访问 │  │  文件 或 网站  │  文件/网站  │  │  (选中项信息)         │
│   📁 素材   │  │                │            │  │                      │
│   🌐 example│  │                │            │  │                      │
│ ▸ 此电脑    │  └────────────────┴────────────┘  │                      │
│   C:       │   ← 可拖拽分栏 →                    │                      │
│            │                                    │                      │
├────────────┴──────────────────────────────────┴──────────────────────┤
│ ▾ DSH 助手面板  [会话][产物][日志][设置]      ← 可拖拽改高度/停靠        │  240px
├──────────────────────────────────────────────────────────────────────┤
│ 状态栏: 3 项选中 · 12.4 MB          DSH 已连接 · Claude Sonnet          │  24px
└──────────────────────────────────────────────────────────────────────┘
```

**关键：DSH 面板在底部横贯全宽**，而不是挤在左下角一小块。

> 这一点是对用户"左下角 AI 助手"要求的**修正性设计**。AI 面板承载会话流、工具卡片、产物预览——这些内容天然是**宽的**（代码块、表格、diff 都横向铺满）。挤在左下角会导致每个卡片只能有 300px 宽，可用性极差。
>
> **折中**：面板默认停靠底部（全宽），但**可拖拽停靠到任意边**——拖到左边就是"左下角"，且面板内边距收紧、卡片转为紧凑模式。**用户要的形态都在，一个都不少。**

### 2.2 区域规格

| 区域 | 宽度/高度 | 可调整 | 说明 |
|---|---|---|---|
| 标题栏 | 40px | 否 | 标签页 + 工作区选择器 |
| 导航树 | 240px（折叠 0） | 是 | 快速访问 / 此电脑 / 工作区 |
| 窗格区 | flex | 分栏比例可拖 | 2–4 个窗格 |
| 详情栏 | 300px（折叠 0） | 是 | 选中项属性 / 预览 |
| DSH 面板 | 240px（折叠 40px） | 是 | 停靠边：bottom / left / right / floating |
| 状态栏 | 24px | 否 | 选择计数、连接状态 |

---

## 3. 核心概念：窗格（Pane）

### 3.1 窗格是容器，内容类型可变

```
Pane { id, kind, ... }
PaneKind = 'files' | 'web' | 'preview' | 'diff'
```

**关键设计**：窗格**不绑定**内容类型。同一窗格可以先显示文件夹，再显示网站，再切回来——**各自保留状态**（目录位置、滚动位置、地址、历史）。

这直接对应用户"在文件夹里可以打开网站，不需要去多次跳转"。

### 3.2 统一地址栏（Location）

**一个输入框，同时接受两种目标**：

| 输入 | 解析结果 | 行为 |
|---|---|---|
| `C:\Users\me\Docs` | `file` | 打开文件窗格 |
| `C:\Users\me\Docs\a.txt` | `file` | 打开文件窗格并选中该文件 |
| `https://example.com/docs` | `web` | 打开网站窗格 |
| `example.com` | `web` | 补全为 `https://` |
| `~/Projects` | `file` | 展开家目录 |
| `alias/子目录` | `file` | 别名导航（Phase 3） |

**解析规则**（`resolveLocation`）：

```
1. 匹配 /^[a-zA-Z]:[\\/]/ 或以 / 或 ~ 开头  -> file
2. 匹配 /^https?:\/\//i                      -> web
3. 匹配 /^[a-z0-9-]+(\.[a-z0-9-]+)+/ 无空格    -> web (补 https://)
4. 其余（含含空格的路径）                      -> file
```

**面包屑**同样统一：文件路径显示分段文件夹图标，网站路径显示域名 + 路径段。可点击任一段直接跳转到该级。

### 3.3 网站即虚拟目录

这是融合成立的关键抽象。网站在数据模型上与文件夹同构：

```
type Location =
  | { kind: 'file'; path: string }
  | { kind: 'web';  url: string; segments: Segment[] }
```

| 机制 | 文件 | 网站 |
|---|---|---|
| 前进/后退 | 目录历史 | URL 历史 |
| 面包屑 | 路径分段 | 域名 + 路径分段 |
| 收藏 | 快速访问条目 | 快速访问条目（🌐 标记） |
| 拖放 | 文件拖放 | 链接拖放 → 生成 `.url` |
| 新标签 | 目录 | URL |

**实现**：网站窗格内部用一个 `<iframe>`。跨域限制导致不能读 DOM，所以：
- 原型阶段：iframe 只做**视觉呈现**，导航靠地址栏和链接点击（`target="_top"`）
- Phase 2：改用 Electron `<webview>` + Playwright 附加，才能真正"Agent 操作用户眼前的页面"

---

## 4. 动作表（Action Registry）

### 4.1 模型

```ts
type Risk = 'read' | 'view' | 'organize' | 'create' | 'move' | 'system' | 'external' | 'delete' | 'permanent_delete' | 'user_only'

type PermissionGroup =
  | 'view'        // 查看与界面
  | 'organize'    // 整理 Weave
  | 'create'      // 新建
  | 'files'       // 移动、重命名和删除
  | 'external'    // Weave 之外的效果
  | 'locked'      // 只能你自己做
  | 'web'         // 网站访问（我们新增，Pulse 无）
  | 'submit'      // 提交与支付（我们新增，Pulse 无）

interface ActionDef {
  id: string           // 'domain.action'，小写 + 下划线
  title: string
  risk: Risk
  group: PermissionGroup
  scope?: 'root' | 'session'
  keywords?: string[]
  run: (args: any, ctx: ActionContext) => Promise<ActionResult>
  fill?: (ctx: ActionContext) => ActionState  // 当前可用性 + 禁用原因
}
```

### 4.2 风险类 → 权限组映射

**抄 Pulse**（已核实其分组表），另加两组网站相关的：

| 风险类 | 组 | 默认 | 打开后 |
|---|---|---|---|
| `read` / `view` | view | **开** | 直接执行 |
| `organize` | organize | 关 | 直接执行，可撤销 |
| `create` | create | 开 | 每次询问，可"始终允许此文件夹" |
| `move` / `delete` / `permanent_delete` | files | 关 | 每次显示计划并询问 |
| `system` / `external` | external | 关 | 每次询问，**不能始终允许** |
| `user_only` | locked | — | **始终拒绝** |
| （网站只读） | web | **开** | 直接执行；新域名首次询问 |
| （提交/支付） | submit | 关 | 每次询问，带上下文摘要 |

### 4.3 动作表是唯一入口

**同一个动作，五个入口共用**（这是 Pulse 最重要的设计，直接采用）：

```
动作注册表 (Action Registry)
    ├── 菜单栏 / 右键菜单
    ├── 快捷键
    ├── 命令面板 (Ctrl+Shift+K)
    ├── DSH 助手 (AI 调用 run_action)
    └── MCP Server (外部 AI 调用)
```

**约束**：
- 动作 id 一经发布不可改（MCP 客户端按 id 调用）
- `fill()` 必须说真话：不可用时给出原因，AI 不会去试
- 每个动作提供 `undo`，且只在"状态仍是这个动作留下的样子"时才恢复

### 4.4 原型需要的动作

```
nav.go(path)                  read    转到路径
nav.back() / nav.forward()    view    后退 / 前进
pane.split(dir)               view    分栏
pane.close()                  view    关闭窗格
pane.focus(id)                view    聚焦窗格
file.open(path)               view    在窗格打开
file.openWeb(path)            view    在窗格打开网址（网站即虚拟目录）
web.open(url)                 view    在窗格打开网站
web.back() / web.reload()     view    网站后退 / 刷新
bookmark.add(url)             organize 收藏
file.rename(paths, pattern)   move    批量重命名
file.move(paths, dest)        move    移动
file.delete(paths)            delete  删除到回收站
file.newFolder(dir)           create  新建文件夹
assistant.open()              view    打开助手面板
assistant.dock(edge)          organize 改变助手面板停靠边
assistant.run(text)           view    发送消息给 DSH
```

---

## 5. DSH 助手面板

### 5.1 结构

```
┌─────────────────────────────────────────────────────────────┐
│ ▾ DSH 助手   [会话][产物][日志][设置]      ● 已连接  ⏻     │
├─────────────────────────────────────────────────────────────┤
│                                                            │
│  ┌─ 用户 ────────────────────────────────────────────────┐ │
│  │ 抓取 example.com 的套餐列表，存成 csv                  │ │
│  └───────────────────────────────────────────────────────┘ │
│                                                            │
│  ┌─ DSH ─────────────────────────────────────────────────┐ │
│  │ ▸ browser.fetch("https://example.com")       ✓ 200   │ │
│  │   找到 12 个套餐                                      │ │
│  │ ▸ browser.to_table(".plans")                   ✓     │ │
│  │   → data/example.com/plans.csv  (12 行)              │ │
│  │ ▸ browser.save(as="csv")                        ✓     │ │
│  └───────────────────────────────────────────────────────┘ │
│                                                            │
│  ┌─ 产物 ────────────────────────────────────────────────┐ │
│  │ 📄 data/example.com/plans.csv    [在 Weave 中打开]    │ │
│  └───────────────────────────────────────────────────────┘ │
│                                                            │
├─────────────────────────────────────────────────────────────┤
│  给 DSH 发消息…                                    [发送]   │
└─────────────────────────────────────────────────────────────┘
```

### 5.2 工具调用卡片

工具调用**不是 JSON 文本**，而是结构化卡片：

| 状态 | 外观 |
|---|---|
| 运行中 | 折叠行 + 旋转指示 + 动作名 |
| 成功 | 折叠行 + ✓ + 摘要（`✓ 200 · 找到 12 个套餐`） |
| 失败 | 展开 + 红色错误 + 错误码 |
| 产物 | 展开 + 文件行 + "在 Weave 中打开" |

**可交互**：折叠/展开、点击产物直接在 Weave 打开、失败卡片显示"重试"。

### 5.3 可插拔性

```ts
interface AssistantProvider {
  id: string
  name: string
  connect(): Promise<void>
  disconnect(): Promise<void>
  send(text: string, ctx: WeaveContext): AsyncIterable<AssistantEvent>
  capabilities(): { tools: boolean; artifacts: boolean; streaming: boolean }
}
```

实现：`DshAssistantProvider`（MCP）、`McpAssistantProvider`（任意 MCP）、`NullAssistantProvider`（未配置）。

**原型阶段**：用 `MockAssistantProvider` 模拟流式会话 + 工具卡片 + 产物。

---

## 6. 原型实现结构

```
weave/
├── index.html                 # 原型入口
├── vite.config.ts
├── src/
│   ├── main.tsx
│   ├── App.tsx                # 布局骨架
│   ├── styles/
│   │   ├── tokens.css         # 主题 token（深/浅）
│   │   └── app.css
│   ├── core/
│   │   ├── actions.ts         # 动作表（§4）
│   │   ├── permissions.ts     # 权限门（§4.2）
│   │   ├── location.ts        # 统一地址解析（§3.2）
│   │   └── types.ts
│   ├── state/
│   │   └── store.ts           # 布局 + 窗格 + 会话状态
│   ├── mock/
│   │   ├── fs.ts              # mock 目录树
│   │   └── assistant.ts       # MockAssistantProvider
│   └── components/
│       ├── TitleBar.tsx
│       ├── NavTree.tsx
│       ├── PaneGrid.tsx
│       ├── Pane.tsx           # 容器：files | web
│       ├── FilePane.tsx
│       ├── WebPane.tsx
│       ├── LocationBar.tsx    # 统一地址栏 + 面包屑
│       ├── DetailBar.tsx
│       ├── AssistantPanel.tsx
│       ├── ToolCallCard.tsx
│       ├── StatusBar.tsx
│       └── CommandPalette.tsx
└── tools/
    ├── install-deps.mjs
    └── tar.mjs
```

---

## 7. 交互契约（原型必须可演示的流程）

| # | 流程 | 验收 |
|---|---|---|
| F1 | 导航树点击文件夹 → 中栏窗格显示内容 | ✅ |
| F2 | **窗格内就地打开网站**：选中 `example.url` → 双击 → **同一窗格**变成网站视图，地址栏变 URL，标题栏图标变 🌐 | ✅ **核心** |
| F3 | 窗格内 Ctrl+Tab 在"文件夹 ↔ 网站"来回，各自保留滚动位置 | ✅ **核心** |
| F4 | 统一地址栏：输入 `https://example.com` → 当前窗格切网站；输入 `C:\...` → 切文件 | ✅ **核心** |
| F5 | 面包屑：文件显示分段，网站显示域名+路径，点击跳转 | ✅ |
| F6 | 分栏：拖拽分隔条，比例可调；新增/关闭窗格 | ✅ |
| F7 | DSH 面板：发送消息 → 流式出现工具调用卡片 → 出现产物 → 点击产物在 Weave 打开 | ✅ **核心** |
| F8 | DSH 面板停靠边切换：bottom ↔ left | ✅ |
| F9 | 命令面板 Ctrl+Shift+K → 搜动作 → 执行 | ✅ |
| F10 | 选中文件 → 详情栏显示属性 | ✅ |
| F11 | 批量重命名：步骤 + 实时预览 + 应用 | ✅ |
| F12 | 快捷访问混合文件夹与网站 | ✅ |

---

## 8. 原型验收标准

- `npm run web` 后浏览器打开可交互，**F1–F12 全部可演示**
- 深色/浅色主题切换正常（跟随系统或手动）
- 键盘可达：Tab 遍历、Enter 激活、Esc 关闭浮层
- 无控制台报错
- 窗口宽度 ≥ 1024 时布局不破；< 900 时导航栏自动折叠

---

## 9. 原型 → 产品的映射

| 原型 | 产品实现 | 阶段 |
|---|---|---|
| `mock/fs.ts` | DSH `workspaceFiles` 服务 | Phase 1 |
| `MockAssistantProvider` | `DshAssistantProvider`（MCP stdio） | Phase 3 |
| `<iframe>` 网站窗格 | Electron `<webview>` + Playwright 附加 | Phase 2 |
| 动作表 in-memory | 动作表 + 插件贡献 + MCP `find_actions`/`run_actions` | Phase 3 |
| 布局 state | 持久化（配置目录），每 Session 独立 | Phase 1 |
| 权限门 UI | 确认卡片 + 计划卡 + 撤销栈 | Phase 3 |
| — | Weave MCP Server（暴露给 DSH） | Phase 3 |

---

## 10. 未决问题（进入实现前需确认）

1. **DSH 面板停靠形态**：默认底部全宽，还是默认左侧（用户原话"左下角"）？
   → 建议：默认底部全宽，左侧为可拖拽选项。
2. **窗格数上限**：2 / 3 / 4？
   → 建议：最多 4，2 为默认。
3. **网站窗格用 iframe 还是 webview？**
   → 原型用 iframe（浏览器可直接跑）；产品用 `<webview>`。
4. **是否需要"网站 + 文件"同屏对照**（左网站右文件）？
   → 这是"融合"最有说服力的形态，建议加一个"对照模式"。
