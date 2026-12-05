# nativefile.md 评审与补充

> 评审对象：`E:\tmp\sj\nativefile.md`（245 行）
> 对照：`specs/weave-merged-architecture.md`（我上一版合并方案）
> 日期：2026-12-05

---

## 〇、一句话结论

**nativefile.md 的四条宪法是对的，但其中第 1 条直接否掉了我上一版方案的底座。**
我必须在开工前把这个冲突摆出来，否则又会白做一轮。

同时它缺三块：**UI 拆解、形态先行、给 Agent 的操作规程（skill）**。
你这次提的三条要求，正好补上其中两块。

---

## 一、你提的三条要求怎么落地

### 1.1 源适配器：优雅的加载点（不绑定飞书）

你的判断是对的：**不能把飞书写进核心**，因为明天就可能是 Google Docs、腾讯文档、Notion。

#### 契约 B：源适配器

```ts
interface SourceAdapter {
  id: string                    // 'feishu' | 'gdocs' | 'tencentdocs' | 'notion' | 'local'
  name: string
  capabilities: {
    list: boolean               // 能枚举
    fetch: boolean              // 能取正文
    revision: boolean           // 有权威版本信号
    write: boolean              // 能回写
    auth: 'oauth' | 'cookie' | 'none'
  }
  init(ctx: AdapterContext): Promise<void>
  list(scope: Scope): AsyncIterable<RemoteItem>
  fetch(item: RemoteItem): Promise<RawDocument>
  revisionOf(item: RemoteItem): Promise<string | null>
  dispose(): Promise<void>
}
```

**核心不是接口，是"两种实现方式"** —— 这才是优雅的加载点：

```
SourceAdapter（契约）
├── ApiAdapter        HTTP + OAuth，快、批量、有 revision
│                     ↳ 飞书 / Notion 这类有开放 API 的
└── ChromiumAdapter   驱动系统 Chrome，借用户登录态
                      ↳ Google Docs / 腾讯文档 / 任何有网页的文档站
```

#### 为什么 ChromiumAdapter 是"优雅"的关键

**它不需要为每个站点写代码 —— 它是一份抽取规则。**

我们已经有的机制正好是这个形态：

| 已有能力 | 在适配器里的角色 |
|---|---|
| `weave_browser_snapshot` | 拿页面语义快照（1106 字节/页） |
| `weave_browser_extract` | 按选择器抽正文 |
| `weave_rules_run` | 规则文件化、可重放 |
| `persist:weave` 分区 | 用户登录态复用 |

所以：

```json
{
  "id": "gdocs",
  "name": "Google Docs",
  "match": ["https://docs.google.com/document/*"],
  "adapter": "chromium",
  "extract": {
    "kind": "records",
    "root": ".kix-page-content-wrapper",
    "fields": { "text": { "selector": ".kix-lineview-text-block" } }
  },
  "revision": { "kind": "selector", "selector": "[data-doc-revision]" }
}
```

**新增一个文档源 = 加一份 JSON，不改一行代码。** 这是这个加载点的价值 —— **但只对"静态/半静态 DOM 站点"成立。**

#### ⚠️ 修正：这个说法对目标站点不成立（两份评审都指出）

原版示例用了 `.kix-page-content-wrapper` / `.kix-lineview-text-block` / `[data-doc-revision]`。
核实结果：

- **Google Docs 已是 canvas 渲染，正文不在 DOM 里**；`.kix-*` 是旧版 DOM 的残留
- `[data-doc-revision]` 这个属性**不存在**；权威版本要走 Drive API 的 `revisionId` / `modifiedTime`
- 腾讯文档的渲染方式需实测，不能照抄 Google Docs 的结论

于是出现一个反转：

> **需要 ChromiumAdapter 的站点（canvas 自绘编辑器），恰恰最不能用选择器抽；
> 能用选择器抽的站点，多半有 API。**

所以"API 为主、Chromium 为辅"对目标站点不成立 —— "辅"实际成了主路径。

#### 修正后的三级模型

| 级别 | 适用 | 手段 |
|---|---|---|
| **ApiAdapter** | 有开放 API（飞书、Notion、Google Drive） | 权威 ID / revision / 分页 / ACL |
| **ChromiumAdapter（规则）** | 静态或半静态 DOM 站点 | JSON 规则 + 选择器 |
| **SitePlugin（代码）** | canvas / 虚拟 DOM / 特殊登录（Google Docs、腾讯文档） | 导出、剪贴板、网络拦截、必要 OCR；**必须有站点级 fixture 与回归** |

**"一份 JSON 通吃"是错的。** 正确表述：规则覆盖长尾静态站点，主流云文档需要站点插件。

另外：1106 字节/页是**视口快照**，不等于整篇正文；长文档要滚动拼装。

而且规则可以**由 AI 生成**：让 DSH 打开目标页面、读快照、试抽、把规则写出来，人只审 diff。
这和 Pulse 的"站点改版改 JSON"是同一个思路，只是这里连写 JSON 都能委托出去。

#### 双通道（照 nativefile.md 的判断）

| 通道 | 用途 | 纪律 |
|---|---|---|
| **API 为主** | 批量同步、revision 增量 | ACL 失败即停，不静默跳过 |
| **Chromium 为辅** | 用户态补盲区、交互动作 | **DOM 脆弱，不当批量主力** |

这条我完全同意它的判断，而且我们的 Chromium 层是现成的。

---

### 1.2 助手面板 = 启动器，不是聊天框

你说得对。我做的自定义聊天 UI 是错的方向 —— 它永远比不上 DSH/Claude 自己的界面。

#### 面板职责收窄为三件事

```
助手面板
├── 发现：检测本机装了哪些助手（DSH / Claude Desktop / Qoder / 自定义）
├── 拉起：启动进程 / 打开其 Web 界面 / 唤起其客户端
└── 交接：把当前语境递过去（选中项、当前目录、KB 路径、MCP 端点、skill 路径）
```

#### 交接内容（这是面板唯一的技术价值）

```json
{
  "workspace": "D:\\work\\项目A",
  "knowledgeBase": "D:\\work\\项目A\\.folder",
  "selection": ["D:\\work\\项目A\\spec.md", "D:\\work\\项目A\\src"],
  "mcp": { "command": "node", "args": [".../weave-mcp.cjs"] },
  "skill": ".../skills/weave-folder/SKILL.md",
  "hint": "用户当前选中了 2 项，可用 weave_get_context 读取更多"
}
```

#### 三种拉起方式（按可用性降级）

| 方式 | 适用 |
|---|---|
| **Web 界面内嵌** | 助手提供 Web UI（DSH 的 GUI）→ 面板内 webview 打开 |
| **客户端唤起** | 助手是独立客户端（Claude Desktop）→ 拉起进程 + 剪贴板/文件交接 |
| **仅 MCP** | 用户自己开客户端 → 面板只显示配置与活动日志 |

**判定原则**：面板不实现任何 AI 能力，只做"把它叫来并把话递到"。

---

### 1.3 给 DSH/Claude 的 Skill（这是最关键的补充）

你的原话：**"要有一个 skill 给到 DSH/Claude 等来管理优化文件夹，在文件夹里面建立知识库"**。

这条 nativefile.md 完全没有。它假设 Agent 自己会，但 Agent 不会 —— 它不知道：

- `.folder/` 的结构和语义
- 什么时候该建知识库、什么时候不该（小文件夹不值得）
- 哪些动作必须先确认
- 索引贵不贵、什么时候该增量、什么时候该全量
- 删除是 tombstone，不能物理抹除

#### Skill 内容（`skills/weave-folder/SKILL.md`）

```
# Weave 文件夹管理

## 何时读这个 skill
用户在 Weave 里让你处理文件夹、建立知识库、整理资料时。

## 你必须先知道的事实
- 每个文件夹可以有自己的知识库，落在 <folder>/.folder/
- .folder/ 里有：events.log（唯一权威）、index.duckdb、lance/、ontology/
- 事件日志是脊柱，其余是可重建投影
- 删除是 tombstone，不是物理删除；检索必须过滤 deleted
- 索引有成本（嵌入调用），不要对每个文件夹都建

## 建知识库的判据
建议建：文档 > 20 个，或用户明确说"以后要常查"
不建议：临时目录、node_modules、下载文件夹
必须先问用户：文件夹 > 10 GB

## 标准流程
1. weave_get_context 读当前状态
2. 统计文件数与体积（weave_list_dir / 递归）
3. 判断是否值得建，向用户说明理由与预计耗时
4. 用户确认后 → weave_index_add
5. weave_index_status 轮询，报告进度
6. 完成后 weave_index_search 自测一条，证明可用

## 硬约束（违反即失败）
- 破坏性操作（删除/移动/覆盖）必须先 preview + 用户确认
- 不要直接改 .folder/ 里的任何文件，只通过 MCP 工具
- ACL/权限失败即停，不要跳过继续
- 向模型发送文件内容前，提示数据边界
```

#### Skill 的分发方式

- 作为 Weave 插件的一部分（`skills/` 目录）
- 面板交接时把路径给助手
- DSH/Claude 支持 skill 的自动加载；不支持的，把内容作为首条上下文注入

**这是"AI 能管理文件夹"从口号变成能力的关键一步** —— 不写 skill，模型只能瞎猜。

---

## 二、nativefile.md 比我方案强的地方（我漏了）

| 它的判断 | 我错在哪 |
|---|---|
| **全机一个 Chrome，不捆绑 Chromium** | 我用 Electron = 捆绑 Chromium；用户日常还开 Chrome 就是两份 |
| **系统 Chrome 托管实例** | 我上一轮只比较了 Electron vs CEF，**漏了"系统 Chrome"这个第三条路** |
| **知识长在文件夹身上**（`.folder/` 随目录落盘） | 我的方案把索引放在应用数据目录，文件夹搬走知识就丢了 |
| **事件日志是唯一脊柱，存储是可重建投影** | 我只有"chunk 表"，没有事件溯源，没有时间旅行 |
| **签名 + 哈希链**（防篡改 vs 真实性分开） | 完全没有 |
| **move 保身份**（搬移是连续事件，不是删了重建） | 没考虑 |
| **单写者 + 文件锁** | 没考虑 |
| **Chrome 136+ 默认 profile 禁 CDP，必须专属 user-data-dir + port 0 + DevToolsActivePort** | 不知道这条，很有价值 |
| **端点经 stdin 传递，不走 argv、不进前端** | 我的 MCP 令牌走 mcp.json 文件，比 stdin 弱 |
| **Tauri 2.0 稳定版即可** | 我上一轮否 Tauri 是因为 3.0 是 alpha，**漏了 2.0 稳定版这条路** |

---

## 三、nativefile.md 还缺什么（我要补的）

### 3.1 UI 形态完全没拆解（最大缺口）

它写"Pulse 级原生体验"，然后没有下文。**"Pulse 级"不是需求，是形容词。**

我上一版的 P0/P1/P2 拆解应该并进来：

| 级别 | 项数 | 我们现状 |
|---|---|---|
| P0 没它就没产品感 | 9 项（多窗格、地址栏、五视图、列配置、搜索、预览矩阵、批量重命名、标签、设置页） | 2.5 项 |
| P1 专业感 | 8 项 | 0 |
| P2 需原生 | 5 项 | 0 |

### 3.2 没有"形态先行"这一步

Pulse 的 20 个 HTML mockup 是它 UI 好看的根本原因。nativefile.md 的路线图是
"当天验 CDP → 第一周索引 → 第一个月飞书"，**UI 一个字没提**。

**必须补 M0：5 个可点 mockup，定稿再实现。** 这是上一轮我最大的教训。

### 3.3 `.folder/` 的同步冲突（它没提，但会真的坏）

**如果 `.folder/` 在文件夹里，而这个文件夹通过 OneDrive / 坚果云 / iCloud 同步，
索引文件会被同步到别的设备，两边同时写就会损坏。**

#### ⚠️ 修正：我原版提的解法不存在

原版写"生成 `.onedriveignore` / 类似标记"。核实结果：

- **OneDrive 没有 `.onedriveignore`**
- 也不支持对同步根下的任意子目录单独排除（只能在根上"选择文件夹"）
- Dropbox / 坚果云 / iCloud 同样没有通用机制

更根本的矛盾：**"排除同步"恰好让"知识随文件夹迁移"在主路径上失效** ——
用户换机靠的就是同步，知识却留在旧机。

而且 `.folder/` 里 chunk 是**正文明文**，文件夹被共享或打包发给同事时一并泄露；
落在 git 仓库里还会被提交。

#### 真正可行的三选一（必须选，写进非目标）

| 方案 | 优点 | 代价 |
|---|---|---|
| **A. AppData + 文件夹指纹关联** | 不参与同步、不泄露 | 失去"知识随文件夹迁移" |
| **B. `.folder/` 只存事件与元数据，向量可重建** | 体积小、泄露面小 | 换机后需重建向量（花钱花时间） |
| **C. 显式"导出知识包"** | 迁移可控、可加密 | 多一步操作，用户可能不点 |

**我倾向 B + C 组合**：事件与元数据随目录走（小、可加密），向量本地重建，需要迁移时显式导出。

另外必须定义：云占位文件默认**不触发 hydrate**（否则索引会拉全量下载）、只读目录只索引不写。

### 3.4 索引成本模型缺失

- 嵌入调用是花钱和花时间的
- 一个 500 GB 的文件夹要跑多久？多少 token？
- 用户能不能设预算上限？
- 没有嵌入服务（离线）时降级成什么？（纯关键词检索？）

**建议**：加"预算 + 降级"两条。
- 预算：每日嵌入 token 上限，超了暂停并提示
- 降级：无嵌入服务时退化为 DuckDB 全文检索（FTS），功能降级但可用

### 3.5 空状态与首次进入

新文件夹没有 `.folder/` 时，UI 显示什么？什么时候提示建库？
不能一进目录就开始扫 —— 那会让大目录卡死。

**建议**：状态栏显示"未建立知识库"，用户点一下才建；超过阈值先估算再问。

### 3.6 权限模型（插件能干什么）

它有签名，但**签名只解决"代码来源可信"，不解决"它能干什么"**。

必须补：插件能力声明 + 运行时限制。

```json
{
  "permissions": {
    "fs": ["read:<workspace>"],
    "network": ["api.feishu.cn"],
    "browser": ["https://*.feishu.cn/*"]
  }
}
```

### 3.7 隐私边界只有一句话

"向模型发送文档内容前显式提示数据边界" —— 太笼统。要具体：

- 哪些内容**永不外发**（`.env`、密钥、`.ssh`）
- 本地模型 / 远程模型分别什么策略
- 是否支持"仅本地嵌入 + 本地模型"全离线模式
- 外发前的可审计记录（哪个文件、哪段、发给了谁）

### 3.8 可访问性与国际化

Pulse 有 l10n CI（`catalog.tsv` → 代码生成 + 拦截手写字符串）。这里完全没有。
**建议**：从第一天就上"文案单一来源 + CI 检查"，后期补成本高得多。

### 3.9 性能指标没有数字

"Pulse 级"、"10MB 量级"都是形容词。要给可验收的数字：

| 指标 | 目标 |
|---|---|
| 冷启动到可交互 | < 1.5 s |
| 万条目录首屏 | < 300 ms |
| 滚动帧率 | ≥ 55 fps |
| 空闲内存 | < 200 MB |
| 索引吞吐 | > 50 文档/分钟（本地嵌入） |

---

## 四、必须解决的冲突：Electron vs "全机一个 Chrome"

> ⚠️ **本节已按两份独立评审修订（2026-12-05）。原版有一处严重错误，见 4.0。**

### 4.0 我先承认一个错误

本文件原版在这里写"系统 Chrome 承载：**网页窗格**"，并称"真实损失只有 Electron 主进程 + webview 窗格"。

**这是错的，而且是性质最坏的一种错：我把 nativefile.md 自己诚实承认的代价删掉了。**

nativefile.md 原文（§2.5 / §六）：

> "**窗口编排替代嵌入**"
> "窗口融合感弱于 CEF 嵌入——**两个协作窗口而非一个混合窗口**，这是约束 1 的定价"

也就是说：**选了系统 Chrome，网页就不在窗格里，而是在另一个 OS 窗口里。**
"文件与网页互相看见"这个唯一差异点，在 Tauri + 系统 Chrome 下**不存在**。

我不该把它写成"网页窗格"。

### 4.1 "全机一份"必须拆成三个命题

原版把"全机 1 份"当成结论，实际它只在一种读法下成立：

| 命题 | Electron | Tauri + 系统 Chrome | 说明 |
|---|---|---|---|
| ① 安装包是否携带内核 | ❌ 携带（358 MB） | ✅ 不携带 | 唯一真正满足的读法 |
| ② 运行期内核实例数 | 2（应用 + 日常 Chrome） | **2**（WebView2 + Chrome） | WebView2 也是 Chromium 内核 |
| ③ 是否复用用户已有 profile | 是（同一 Electron 分区） | **否**（专属 profile = 全部重新登录） | 见 4.2 |

**"全机一个 Chromium 在跑"这个更强的命题，Tauri 也不满足。**

### 4.2 专属 profile 与"借用户登录态"互斥

Chrome 136+ 禁止在**默认 profile** 上开 CDP。所以：

- 能开 CDP 的 profile ⇒ 一定是干净 profile ⇒ 飞书/Google/内部系统**全部重新登录**
- 要复用日常登录态 ⇒ 必须让托管 Chrome **成为日常浏览器**（nativefile.md 把它列为前置决断）

这不是"借用户登录态"，是**换一个日常浏览器**。原版漏了这条前置决策。

### 4.3 真实的迁移代价（原版系统性低估）

原版说"真实损失只有两样"。实际可数的耦合：

| 组件 | 规模 | Tauri 下 |
|---|---|---|
| `preload.cjs` IPC 通道 | **40 个 invoke** | 全部重做成 Tauri commands |
| `src/core/fs-bridge.ts` | 9.7 KB | 重写 |
| `webview-bridge.ts` | 全量 | **无对应物** |
| `Pane.tsx` | 26 KB（`<webview>` 生命周期） | 重写 |
| `browser-driver.cjs` | 快照/抽取/表格全依赖 `webContents` | **改为 CDP，全部重验** |
| `tools/verify-electron.mjs` | **61 KB / 99 项** | 作废，重写一套 |
| Node sidecar | — | 需自带 Node 运行时（SEA/打包），与 nativefile"不内嵌 Node"冲突 |

**迁移应单列 4–6 周，不是 0。**

### 4.4 结论：这是二选一，不能出混合体

| 选择 | 得到 | 失去 |
|---|---|---|
| **要融合** | 网页真在窗格里（`<webview>` / CEF 嵌入） | 违反"不捆绑 Chromium"，全机两份 |
| **要一个 Chrome** | 不捆绑、内核实例最少 | **失去融合**，退化为两个协作窗口 + 原生 UI（React UI 也保不住） |

**第三条路（Win32 `SetParent` 把外部 Chrome 窗口塞进 Tauri 窗口）需要先做 2 周 spike** 验证裁剪、焦点、airspace 合成、无障碍，否则不能写进方案。

**原版"Electron 出局"这个结论下得太快 —— 它默认了"一个 Chrome"比"融合"更重要。这应该由你决定，不是我替你定。**

---

## 五、修正后的架构（**前提：你选了"一个 Chrome"**）

> 如果你选"要融合"，本节作废，回到 Electron/CEF 方案。见 4.4。

```
系统 Chrome（受控实例，专属 profile）
  专属 --user-data-dir + --remote-debugging-port=0
  承载：文档站 / 助手 Web UI
  ⚠️ 是【独立 OS 窗口】，不是窗格内嵌（窗口编排，非嵌入）
        │
        │ CDP（回环 + 端点经 stdin + 不进前端）
        │ 优先尝试 --remote-debugging-pipe（fd 3/4，无端口，无同用户进程窃听面）
        ▼
Tauri 2.0 控制面（Rust）
├── 文件管理 UI（WebView2 + React —— 组件可复用，IPC 全改）
├── 能力层（.folder/ 随目录落盘）
│     events.log（哈希链脊柱）
│     DuckDB（元数据/chunk/血缘）+ LanceDB（向量，后置）+ Kuzu（图谱，更后置）
│     增量索引引擎（独立 worker，不占 UI 线程）
│     ⚠️ 必须定义"唯一写者进程 + 其他进程如何只读访问"
├── 契约 A：MCP Server  ←── DSH / Claude / 任意客户端
├── 契约 B：源适配器宿主 ←── 飞书 / gdocs / 腾讯文档 插件（独立进程）
└── 契约 C：CDP 适配层 + 能力探针（不是"稳定子集"，CDP 无版本承诺）
        │
        └── Node sidecar（改写而非保留）
              weave-mcp / 抓取管道 / 语义快照 / 权限门
              ⚠️ 需自带 Node 运行时，与"不内嵌 Node"约束冲突，需决策
        │
        └── Skill（DSH 专用适配，不是跨客户端协议）
```

---

## 六、补充后的里程碑

| 阶段 | 内容 | 周期 |
|---|---|---|
| **M0** | **5 个可点 HTML mockup**（主界面/五视图/助手面板/搜索结果/设置页）+ 你定稿 | 3 天 |
| **M1** | Tauri 2.0 骨架 + React UI 迁入 + 系统 Chrome 托管（port 0 / DevToolsActivePort） | 1.5 周 |
| **M2** | 文件管理核心：多窗格、地址栏、五视图、列配置、图标系统 | 2 周 |
| **M3** | 搜索（文件名+拼音）+ 预览矩阵 | 1.5 周 |
| **M4** | 能力层最小闭环：events.log + schema_version + DuckDB + 一个签名快照 | 1.5 周 |
| **M5** | 索引引擎 + 混合检索 + MCP 检索工具 | 1.5 周 |
| **M6** | 源适配器契约 + ChromiumAdapter（规则驱动）+ 飞书/gdocs 示例 | 1.5 周 |
| **M7** | 助手面板（启动器）+ **Skill 包** + 上下文交接 | 1 周 |
| **M8** | 插件 v2（Slot UI + 能力 MCP + 权限声明）+ 签名 | 1.5 周 |
| **M9** | 安装器 + 自动更新 + 性能/内存专项 + 可访问性/i18n | 1.5 周 |

**合计约 13–14 周。** 比上一版多 3–4 周，多出来的是能力层、适配器契约和签名/版本化。

---

## 七、需要你确认的三件事

1. **是否接受 Tauri 2.0 + 系统 Chrome**（也就是放弃 Electron 底座）
   - 接受 → 我按上面 M0 开始做 mockup
   - 不接受 → 需要放宽约束 1（接受全机两份 Chromium），架构回到 Electron 版

2. **`.folder/` 遇到网盘同步怎么办** —— 我建议默认排除同步，你确认吗

3. **先做 mockup 还是先做当天可验的 CDP 骨架**
   - 我建议 **mockup 先行**（3 天），因为形态错了后面全白做
   - 但 nativefile.md 的路线图是"当天验 CDP"，如果你更担心技术风险，可以先验 CDP
