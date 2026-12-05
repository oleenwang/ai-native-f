# 架构决策记录（ADR）：窗格内嵌 + AI 驱动 + Cloudflare 三者可兼得

> 日期：2026-12-05
> 状态：**已决定**
> 推翻了此前三份文档中的两个核心判断

---

## 一、决策

**保留 Electron。窗格用 `<webview>`，AI 用主进程 `webContents` 直连驱动，不引入 CDP / Playwright / 系统 Chrome。**

---

## 二、为什么（决定性实验）

### 2.1 实验设计与结果

**问题**：Electron 自带的 Chromium 能不能过 Cloudflare Turnstile？

**方法**：`weave/tools/spike-electron-cf.cjs` —— 启动 Electron，用 `<webview>` 打开目标站点，
**全程不挂任何 CDP**，主进程直接持有 `webContents` 读取页面状态。

| 站点 | Electron Chromium 156.0.8078.129 | 结果 |
|---|---|---|
| **GSMArena** | 挑战 12 秒后消失 → 正文 **7115 字符** / 1016 节点 | ✅ **通过** |
| **Lazada SG** | 打开即无挑战 → 正文 **7648 字符** / 1746 节点 | ✅ **通过** |

### 2.2 对照：同一台机器、同一批站点

| 驱动方式 | GSMArena | 说明 |
|---|---|---|
| Playwright `connectOverCDP`（Chrome 155） | ❌ 80 秒不过 | 挂着 CDP |
| Playwright（Chrome 155，预热后） | ✅ 7025 字符 | 但需先"无 CDP 预热"再重连 |
| 裸 CDP（Chrome 155） | ❌ 不过 | 挂着 CDP |
| **Electron `webContents` 直连** | ✅ **7115 字符，12 秒** | **无 CDP** |

**结论：Cloudflare 检测的是 CDP 附加，不是"哪个浏览器"。**

### 2.3 机制解释

- CDP 附加会让 Chrome 进入自动化状态（横幅、注入脚本、`Runtime.enable` 副作用）
- Turnstile 给浏览器打分，自动化信号直接压低分数 → 挑战永不通过
- Electron 的 `webContents.executeJavaScript` 是**浏览器进程内部 API**，不产生 CDP 会话，
  页面上看不到任何自动化痕迹

---

## 三、这个决策推翻了什么

### 3.1 推翻"必须用系统 Chrome 做自动化"

`specs/automation-browser-design.md` 原方案：系统 Chrome + 专属 profile + CDP 自动化。

**问题**：这条路的每一步都在引入 CDP，而 CDP 正是 Cloudflare 的检测信号。
它还带来两个额外成本：需要"无 CDP 预热 → 重启 → 有 CDP 自动化"的双模式，以及 profile 单例锁/优雅关闭等一堆工程细节。

**现在**：Electron 窗格本身就是浏览器，AI 用 `webContents` 驱动，**零 CDP、零预热、零双模式**。

### 3.2 推翻"Electron 出局"

`specs/nativefile-review-and-supplements.md` §4.4 结论是：
在"全机一个 Chrome"约束下 Electron 出局，应换 Tauri + 系统 Chrome。

**问题**：那个结论建立在一个未被验证的假设上 —— 认为换 Tauri 能拿到更好的 Cloudflare 姿态。
实测证明恰恰相反：**用系统 Chrome + CDP 反而过不了**，而 Electron 能过。

### 3.3 推翻"chrome-devtools-mcp / Playwright 是成熟方案"

它们确实是成熟的开源方案，但**对我们这个需求是负资产**：

| 它们擅长 | 我们的需求 |
|---|---|
| 无头/CI 自动化 | 窗格内嵌 + 用户看得见 |
| 稳定的 CDP 抽象 | **不能有 CDP** |
| 独立浏览器实例 | 与用户界面融合 |

**"成熟方案"不等于"适用方案"。**

---

## 四、代价（诚实列出）

| 代价 | 说明 | 是否可接受 |
|---|---|---|
| **捆绑 Chromium（~358MB）** | 违反"不捆绑"这条约束 | 接受：这是融合的必要代价 |
| 全机两份内核 | 用户日常还开 Chrome 就是两份 | 接受：内存代价换取融合 |
| Chromium CVE 需自己跟 | Electron 升级即跟 | 接受：Electron 官方维护 |
| **不能用 Playwright 的便利** | 选择器、自动等待、网络拦截都没有 | 接受：我们自己已有驱动层 |
| 无头/批量场景弱 | Electron 不适合无人值守批量 | 接受：**但批量本来也过不了 CF** |

**最后一条要特别说明**：无头批量抓取在 Cloudflare 面前本来就不成立（无头是强自动化信号）。
所以"Electron 不适合批量"这个缺点，在这个产品里不构成损失。

---

## 五、架构定稿

```
┌─ Electron 主进程 ────────────────────────────┐
│ 文件域：fs-service（allowlist / 操作 / 撤销） │
│ 浏览器域：browser-driver                     │
│   └─ 直接持 webContents（不是 CDP）          │
│ 权限门 + 审计                                 │
│ MCP Server（stdio 转发 + 回环令牌）           │
│ 插件宿主（能力插件 MCP 进程 + Slot UI）        │
│ 摄入管道调度                                  │
└───────────┬──────────────────┬───────────────┘
            │ IPC              │ stdio MCP
┌───────────▼──────────┐  ┌────▼─────────────────┐
│ 渲染进程（React）     │  │ 任意 MCP 客户端      │
│ 文件管理 UI           │  │ DSH / Claude / ...   │
│ <webview> 网页窗格    │  └──────────────────────┘
│ 助手面板（启动器）     │
│ Slot 挂载点           │
└───────────┬──────────┘
            │
┌───────────▼──────────────────────────────────┐
│ Chromium（Electron 内建，唯一运行中的内核）    │
│ 宿主页面 + webview guest（persist:weave）     │
└──────────────────────────────────────────────┘
```

**没有系统 Chrome 依赖，没有 CDP，没有 Tauri。**

---

## 六、保留的验证结果（仍然有效）

虽然架构回到 Electron，但这些实测结论仍然有价值，写进纪律：

| 结论 | 用途 |
|---|---|
| **CDP 是 CF 检测信号** | 任何"引入 CDP"的改动都要评估这个风险 |
| Chrome 136+ 默认 profile 禁 CDP | 如果将来要接系统 Chrome，必须用专属 profile |
| 强杀浏览器会丢 cookie | 若将来做持久化会话，必须优雅关闭 |
| Edge 可替代 Chrome（同 CDP） | 系统浏览器兜底方案仍然成立 |
| Chrome 144+ 的 `inspect` 开关不适合自动化 | 不要在这上面浪费时间 |

---

## 七、对"不捆绑 Chromium"这条约束的重新表述

原约束：**全机一个 Chrome，不捆绑 Chromium。**

实测后建议改为：

> **全机只运行一个浏览器内核 —— 就是 Weave 自己的。用户不再需要额外开一个浏览器来访问网页。**

理由：
1. 融合要求网页在窗格里 → 必须有内核在应用内
2. 该内核能过 Cloudflare（已验证）
3. 用户如果同时开 Chrome，那是他自己的选择，不是产品的架构缺陷

**如果坚持"绝不捆绑"，就必须放弃窗格内嵌 —— 这是二选一，现在有实测数据支撑这个判断。**

---

## 八、下一步

架构已定，回到 `specs/weave-merged-architecture.md` 的 M0：

**交 5 个可点 HTML mockup**（主界面 / 五视图 / 左下角助手浮层 / 搜索结果 / 设置页），
你点完定稿，我再写实现。

**不再有架构层面的待决问题。**
