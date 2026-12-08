# 测试策略

> 这份文档回答一个问题：**我的验收方法对不对？**
>
> 之前的答案是"不对"。1073 项检查全绿，用户装上 10 分钟撞到三个 bug。
> 下面是从 Google《Software Engineering at Google》第 11/13 章、SQLite
> 《How SQLite Is Tested》里提炼的原则，以及本项目的落地方式。

## 一、先承认：之前的方法错在哪

| 做法 | 依据的原文 | 错在哪 |
|---|---|---|
| 1073 项几乎全起 Electron | "small tests run in a single process… aren't allowed to sleep, perform I/O" | 全是 medium/large，慢且必然 flaky |
| 失败自动重试，重试过算过 | "A bad test suite can be worse than no test suite at all" | 重试把不稳定藏起来，绿是假的 |
| 断言 DOM 选择器存在 | "change-detector tests … fail in response to any change to the production code" | 改样式就红，真 bug 抓不到 |
| 用检查项数量说事 | "coverage only measures that a line was invoked, not what happened as a result" | 数量不是质量 |
| 按功能组织 | SQLite 把 anomaly testing 单列一章 | 只能证明正常路径通 |

## 二、第一性原理：测试到底在证明什么

Dijkstra：**"testing can be a very effective way to show the presence of bugs,
but it is hopelessly inadequate for showing their absence."**

既然证明不了"没有 bug"，测试的价值就只有两件事：

1. **让我敢改代码**（回归保护）
2. **在用户之前发现问题**（缺陷发现）

由此推出四条设计原则：

### 原则 1：测试的好坏取决于它的"判据"（oracle）

如果判据就是我自己的假设，那测试永远抓不到我的误解。
`tab` bug 就是活例子：我写了"应该有 3 个标签"，但没想到"id 必须唯一"。

**所以要三类独立判据：**

| 判据 | 说明 | 本项目用法 |
|---|---|---|
| **不变量（property）** | 不依赖具体输入，任何合法输入都成立 | `isInside` 必须反对称；tab id 必须唯一；undo 只能成功一次 |
| **差分（differential）** | 两个独立实现算同一件事 | markdown 解析：同步 vs worker 必须给出同一份块 |
| **变形（metamorphic）** | 输入变了，输出应该按已知方式变 | 文件改一个字节 → 哈希必变；内容不变 → 重复检测必报 unchanged |

### 原则 2：按**资源**分测试大小，不是按功能

| 大小 | 约束 | 本项目应有比例 |
|---|---|---|
| **small** | 单进程、不碰网络/磁盘/真实时钟 | ≥ 60%（纯逻辑：路径、权限、解析、id、契约） |
| **medium** | 单机、可用临时目录、可起子进程 | ≈ 35%（主进程模块 + 真实文件 + 真 Electron） |
| **large** | 跨机 | 0 |

现状：几乎 100% 是 medium。**这是 25 分钟耗时和 flaky 的根因。**

### 原则 3：flaky 是 bug，不是噪音

重试让 flaky 变成"通过"，于是没人修它，最后没人信这套测试。
**本项目的政策：**

- 重试只用于**定位**（记录第一次失败），**不用于判定通过**
- 出现 flaky 必须修根因：等条件而不是等时间、隔离端口/目录、去掉跨测试共享状态
- `regress` 输出里单列"本次有 N 项曾失败后通过"——这个数必须为 0

### 原则 4：测试的质量要用**能不能抓到缺陷**来衡量

覆盖率只说明"这行被执行过"。真正的度量是**变异得分**：
故意把源码改坏（`>=` 改 `>`，`return ok` 改 `return !ok`），测试必须变红。
抓不到的变异，说明那段代码没被真正测过。

## 三、四条原则怎么落到 Weave

### 层 1：不变量测试（small）

纯函数 + 随机输入，不碰磁盘。

| 对象 | 不变量 |
|---|---|
| `grants.isInside` | 前缀不是包含关系（`projectA` 不覆盖 `projectAB`）；自反；传递 |
| `markdown.parseMarkdown` | 任何输入不抛；块数 ≥ 0；代码块内不解析 heading |
| tab id 生成 | 任何恢复序列下 id 唯一 |
| `contract → generated` | 生成物与契约始终一致（已有 `--check`） |
| 预览缓存 | 上限恒成立；过期项必被丢 |
| `parseByteRange` | 对任意 header 不抛；206 区间必落在文件内；越界必 416 |

### 层 2：模块契约测试（small–medium）

主进程模块 + 临时目录，**断言磁盘状态，而不是 DOM**。

| 模块 | 断言的是状态 |
|---|---|
| `undo-log` | undo.log 行数、undone 标记、失败不标 |
| `content-hash` | 同内容同哈希、改一字节必变 |
| `jobs` | jobs.jsonl 内容、重启后 interrupted |
| `ai-providers` | 目标配置文件的实际内容、卸载后无残留 |

### 层 3：集成 / 交付（medium–large，少量）

只测**接缝**，不测业务逻辑：

- IPC 名与形状对不对
- 协议处理器真的返回字节
- 打包二进制能启动并能完成一次完整操作（as-delivered）

## 四、硬规则

1. **用户报的 bug，先写一个会失败它的测试，再修。**
2. **失败不靠重试变绿。** flaky 要修根因。
3. **新增逻辑优先加 small 测试**，不是再加一套端到端。
4. **核心模块跑变异测试**，抓不到变异的测试等于没写。
5. **测状态，不测选择器**：能断言磁盘/持久化结果就不要断言 DOM 结构。

## 五、当前覆盖对照

| 类别 | 套件 | 大小 |
|---|---|---|
| 不变量 | `verify-properties.mjs` | small |
| 异常注入 | `verify-anomaly.mjs` | small–medium |
| 状态完整性 | `verify-state-integrity.mjs` | medium |
| 模块契约 | `verify-undo` `verify-jobs` `verify-hash` `verify-ai-providers` … | medium |
| 时序竞态 | `verify-hover-timing.mjs` `verify-tabs-persist.mjs` | medium |
| 交付形态 | `verify-packaged.mjs` | medium/large |
| 测试自身的质量 | `tools/mutation-check.mjs` | 元测试 |
