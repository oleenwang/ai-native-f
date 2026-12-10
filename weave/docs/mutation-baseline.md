# 变异测试基线

> 记录**原始分数**，以及**为什么这个分数会失真**。
>
> 这份文档的写法参照了真实项目的做法（见文末"参考"）：不要只报一个数字，
> 要连同"这个数字为什么不能直接当质量结论"一起写下来。硬把数字凑到某个
> 整数门槛，只会逼着人写贴着实现的断言——那是把测试变成负担。

## 当前基线

| 模块 | 原始得分 | 是否在门禁 | 说明 |
|---|---|---|---|
| `byte-range.cjs` | **85.71%** | ✅ | 纯函数，协议读取的判据 |
| `undo-log.cjs` | **84.38%** | ✅ | 撤销语义，数据安全 |
| `content-hash.cjs` | **77.56%** | ✅ | 内容标识，重复检测 |
| **门禁合计** | **82.33%** | ✅ break 80 | 三个数据安全模块 |
| `jobs.cjs` | 66.20% | ⏳ | 任务状态机 |
| `events-log.cjs` | 50.57% | ⏳ | 哈希链 |
| `index-service.cjs` | 44.53% | ⏳ | 切词/索引/检索 |

## 为什么 index-service 只有 44.53%（而且这个是**诚实**的数字）

它一度显示 58.61%，那是**虚高的**：靠直接调用内部函数 `tokenize` 断言权重表
（0.35 / 1 / 0.4）和停用词表（90 个英文词 + 60 个中文功能字）撑起来的。

那批断言已经删掉，理由：

1. **`tokenize` 现在不对外导出**。它只被模块内部三个地方调用（建索引、增量替换、
   查询）。之前导出纯粹是为了给测试调 —— 这正是 Google 说的反面教材：
   *"为了让测试能直接调私有方法而放开可见性"*。
2. **权重和停用词是调参旋钮**，不是契约。把它们固化成断言，下次调权重就得改测试，
   违反"测试只在需求变化时才变"。
3. **它们的"正确值"没有外部可观察的定义**。搜「城市」能命中《城市夜景》是契约；
   「城市」权重是否为 1 是实现选择。

所以剩下的 512 个未杀变异里，有相当一部分**本来就杀不掉是对的**：

- `WEIGHT.*` 的数值
- `LATIN_STOP` / `CJK_UNIGRAM_STOP` 的具体字词
- 增量更新的内部记账（`deadPositions` / `replacementPositions`）——要测它就得
  断言私有状态，是 change-detector test

## 门禁怎么用

**按变更跑，不给全库算总分。**

```bash
node tools/mutation-changed.mjs              # 相对 origin/main 的变更
node tools/mutation-changed.mjs --base=HEAD~3
```

- 本次变更没有动到受监控模块 → 直接通过（正常结果，不是失败）
- 动到了 → 只对这几个文件跑，要求 ≥ 阈值

这是 PIT 官方 FAQ 的建议：*"The most effective way to use mutation testing is
usually to limit analysis to the code that you are changing."*

理由很实际：全库跑一次 30+ 分钟，没人会在提交前跑，门禁就成了摆设。

另有全量度量（不设门槛）：

```bash
node tools/mutation-changed.mjs --files=electron/all   # 或直接
node node_modules/@stryker-mutator/core/bin/stryker.js run stryker.all.json
```

## 提升顺序（按风险，不按分数）

| 顺序 | 模块 | 为什么 |
|---|---|---|
| 1 | `jobs.cjs` | 状态错了用户会以为任务还在跑；且它小、好测 |
| 2 | `events-log.cjs` | 哈希链断 = 历史不可信 |
| 3 | `index-service.cjs` | 搜不到/搜错很烦，但**不丢数据**；且可测面被公开 API 限制 |

模块分数上去，就把它移进 `stryker.conf.json` 的门禁。这是棘轮，不是一次到位。

## 一条纪律

**不要为了分数改结构。**

用户问过一次「拆成小模块是不是更好」，我一度答"是，因为能打到 80%"——那是拿指标
当目标。按 Google 的规则，`tokenize` / `snippetOf` / `foldDocuments` 今天都只有
**模块内部一个或两个消费者**，属于 helper class，*"should be tested through those
classes instead of directly"*，不构成独立单元。

只有当一个 helper 真的变成**多消费者支持库**时，抽出去才有正当理由——那时的理由
是"契约变了"，不是"更好刷分"。

## 参考

- PIT（Java 变异测试参考实现）FAQ：限制在正在改的代码上；有 PR 集成工具
- 《Software Engineering at Google》第 12 章：test via public APIs / test state not
  interactions / strive for unchanging tests / helper class 不该独立成单元
- 真实项目的变异基线文档写法：报原始分数 + 解释失真原因，而不是只报一个数
