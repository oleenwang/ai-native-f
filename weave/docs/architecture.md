# Weave 架构

> 这份文档回答三个问题：**代码怎么分的层**、**为什么这么分**、**哪些是已知的债**。
>
> 它不是愿望清单 —— 每一条都对着当前代码写，改动时请同步改这份文档。

## 一句话

**Weave 是一个本地优先的 AI 原生文件管理器**：文件与网页共用同一套窗格，
AI 通过 MCP 接入，用的是**同一张动作表**，所以 AI 做的事和用户做的事没有区别。

---

## 分层

```
┌─────────────────────────────────────────────────────────┐
│ 渲染层  src/                                            │
│   components/  界面（Preact）                            │
│   core/        纯逻辑（切词、动作表、快捷键、位置、权限）  │
│   state/       store（单一数据源）                        │
│   workers/     重活放 worker（Markdown 解析）             │
└────────────────────┬────────────────────────────────────┘
                     │ preload 暴露的 window.weave（白名单 API）
┌────────────────────▼────────────────────────────────────┐
│ 主进程  electron/                                        │
│   main.cjs          窗口、协议、74+ IPC 通道               │
│   fs-service.cjs    文件读写 + allowlist                   │
│   mcp-tools.cjs     MCP 工具分派（vendor-neutral）         │
│   browser-driver.cjs 网页驱动（用户眼前那个 webview）      │
│   *-service.cjs     索引 / 事件日志 / 任务 / 知识库         │
└────────────────────┬────────────────────────────────────┘
                     │ loopback HTTP（带 token）
┌────────────────────▼────────────────────────────────────┐
│ 外部  weave-mcp.cjs（stdio → HTTP 转发器）                │
│        → Claude Code / Cursor / DSH / 任何 MCP 客户端      │
└─────────────────────────────────────────────────────────┘
```

**关键规则**：渲染层**不碰** `node:fs` / `node:child_process`。
所有系统访问都走 preload 暴露的白名单 API。这条由 `verify-architecture.mjs` 强制。

---

## 三条设计主线

### 1. 契约是单一事实源

```
contract/operations.json          ← 唯一事实源（60 个操作）
        │
        ├─ gen-contract.mjs ──→ src/core/generated/operations.ts
        │                   └─→ electron/generated/mcp-tools.generated.cjs
        │
        └─ 动作表 src/core/actions.ts（只写实现，不写身份）
```

操作的身份（id / 标题 / 风险等级 / 参数 schema / 出现在哪些界面）
**只写在契约里**。菜单、右键菜单、快捷键、命令面板、AI 助手、MCP
全部从这一份派生 —— 这是"AI 和用户操作一致"的机械保证。

改了契约要跑 `node tools/gen-contract.mjs`；CI 用 `--check` 卡住漂移。

当前规模：**60 个操作**（28 个动作 + 32 个 MCP 工具），77 个 IPC 通道。

### 2. 动作表是唯一的执行路径

用户点菜单、AI 调 MCP、快捷键触发 —— 走的是**同一张表**
（`src/core/actions.ts`）。所以：

- AI 能做的事，用户都能做
- AI 不能绕过确认卡
- 授权规则（`core/grants.ts`）按 action id 存储，两边都生效

### 3. AI 能力分两层，都只读或受控

| 层 | 工具 | 风险 | 说明 |
|---|---|---|---|
| **理解** | `weave_get_context` / `weave_folder_profile` / `weave_folder_duplicates` / `weave_folder_suggest` | read | AI 看懂现状 |
| **检索** | `weave_index_search` / `weave_folder_search` / `weave_browser_snapshot` | read | AI 找到内容 |
| **操作** | `weave_run_action` / `weave_move` / `weave_rename` … | write | 走动作表 + 确认卡 |

**整理类工具一律 read-only**：`weave_folder_suggest` 只给方案，
动手必须走 `weave_run_action`，让用户在确认卡里批准。
这样"AI 建议"和"AI 动手"之间永远隔着一道人的确认。

---

## 技术栈与理由

| 选择 | 版本 | 为什么是它 |
|---|---|---|
| **Electron** | 45.6.1 | 需要 `<webview>` + `executeJavaScript` 来通过 Cloudflare Turnstile。CDP 驱动过不了。 |
| **Preact** | 11.3 | React 运行时压缩后约 140KB，Preact 兼容层约 30KB。通过 vite alias 替换，组件代码仍写 React API。 |
| **TypeScript** | 5.x | 契约、动作表、状态都有 schema，靠类型守住一致性。 |
| **Vite** | 5.x | 冷启动 642ms，首屏 285KB。 |
| **pinyin 内核** | 自研（29.7KB 表） | 6763 汉字 / 9185 读音 / 413 音节，**零运行时依赖** —— 应用运行时不需要包管理器。多音字正确（重庆 changqing / zhongqing 都认）。 |

### 明确不用的东西

| 不用 | 为什么 |
|---|---|
| **任何 AI SDK** | AI 是**别人**，不是我们内置的。我们只提供 MCP，让 Cursor / Claude Code / DSH / Qoder 接入。绑死某个 SDK 就绑死了用户。 |
| **打包器（webpack 等）** | Vite 够快，且配置简单。 |
| **拼音 npm 包** | 运行时零依赖是硬要求（用户不该装包管理器）。自己烤进字表。 |
| **状态管理库** | 一个 store 就够，引入 Redux 类的东西只会增加间接层。 |

---

## 关键子系统

### 文件监听（`electron/fs-watch.cjs`）

外部改动要自己反映到界面。三个坑：

1. **前沿去抖**：目录被删后 Windows 的 `fs.watch` 会持续刷上百个事件。
   常规去抖（每次重置定时器）永远等不到静默，通知永远发不出去。
   前沿去抖保证最多 150ms 内一定有一次通知。
2. **自写抑制**（`SELF_QUIET_MS = 400`）：应用自己写完文件时界面已经刷新过，
   再触发一次只会闪一下并制造竞态。
3. **目录消失也要通知**：否则界面停在旧内容上，把"不存在"显示成"空目录"。

### 拼音内核（`electron/search-pinyin.cjs`）

按音节分组存储字表（`音节:汉字|音节:汉字|...`），比 `{城:'cheng',...}`
省 94KB，多音字天然支持（同一字出现在多个音节组里）。

匹配规则：全拼 / 首字母 / 混拼 / 音节前缀 / 字面，命中带 UTF-16 区间用于高亮。

> **同一个概念只能有一份实现。** 渲染层曾经另写了一套（用 pinyin-pro），
> 功能更少、多一个运行时依赖、还会让同一概念有两种行为。
> 现在 `src/core/pinyin.ts` 只是薄封装，由 `verify-architecture.mjs` 强制。

### 知识层（`electron/events-log.cjs` + `folder-core.cjs`）

每个文件夹可以有自己的 `.folder/`：事件日志（哈希链）+ 投影缓存。
删掉应用也不丢数据。哈希链让"历史可不可信"变成可验证的事实。

---

## 测试体系

**46 个套件，按缺陷类别组织**，不是按功能：

| 层 | 套件数 | 特点 |
|---|---|---|
| small | ~20 | 纯逻辑，毫秒级，失败定位快 |
| medium | ~20 | 起 Electron，真实交互 |
| large | 2 | 打包后的 exe、崩溃注入 |

### 门禁

| 门禁 | 阈值 | 说明 |
|---|---|---|
| 回归 | 全部通过、**flake 0** | 任何套件靠重试变绿都不算过 |
| 变异测试 | ≥ 80% | `npm run mutation`，**按变更跑**（PIT 的建议） |
| 架构体检 | 全过 | `verify-architecture.mjs`（含类型检查、TDZ、重复实现）|

### 变异测试为什么按变更跑

全库跑一次 30+ 分钟，没人会在提交前跑，门禁就成了摆设。
PIT 官方 FAQ：*"limit analysis to the code you are changing"*。

`stryker.conf.json`（门禁）只含已达标的模块；
`stryker.all.json`（度量）含全部，用来看进度。

---

## 已知债

| 债 | 影响 | 状态 |
|---|---|---|
| `index-service.cjs` 985 行 | 增量更新的位置记账难测 | 变异得分 44.53%，设了棘轮基线 |
| `jobs.cjs` / `events-log.cjs` | 变异得分 66% / 51% | 度量中，未进门禁 |
| 无代码签名 | SmartScreen 拦截 | 需要证书 |
| 无安装器 | 便携版 | 用户手动解压 |
| 只有 Windows | macOS/Linux 未验证 | Electron 本身支持，但没测过 |
| `tools/` 下 11404 个文件 | 主要是测试产物 | `shots/` 已在 gitignore |

---

## 相关文档

- [产品验收策略](product-testing.md) —— 从用户视角验收什么
- [变异测试基线](mutation-baseline.md) —— 每个模块的分数与失真原因
- [测试策略](testing-strategy.md) —— 缺陷分类、测试大小、门禁原则
- [P2 与用户旅程](p2-and-journey.md) —— 功能清单与验收路径
