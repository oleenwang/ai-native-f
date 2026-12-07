# 操作结果预演（Validate / Preview / Execute）

> 借鉴 Spacedrive 的操作模型。本文是这个功能的契约文档，也是验收依据。

## 问题

Weave 现在的 AI 安全模型是三层：**授权**（grants）、**确认卡**、**撤销**。

用户看到的是一句请求，然后点「允许」。这有三个毛病：

1. **用户不知道会发生什么。** 「把 data 目录下三个月前的照片整理一下」——
   会移动哪些文件？会不会覆盖同名文件？用户只能选择相信或拒绝。
2. **授权是代理式信任。** 「这个文件夹 30 分钟」意思是"我信你，你自己做"。
   用户放弃了知情权，只换来了不被弹窗打扰。
3. **执行后才发现问题。** 撤销是补救，不是预防。

Spacedrive 的做法是让**每个操作**都回答两个问题：

> Validation answers whether it may run and how: permissions, capacity, safety
> rules, and the exact strategy, enforced by the daemon rather than the dialog.
> Preview answers what will exist afterward, projected from the index without
> touching a file.

关键洞察：**预览不碰磁盘**。它从索引投影出执行后的状态，所以可以在真正执行前
让用户「走一遍结果」。对 AI 操作，这比「允许/拒绝」好得多 —— 用户不需要理解
AI 怎么想，只需要看结果对不对。

## 三个动词

### validate(args, ctx) → ActionState & { normalized }

能不能跑、以什么方式跑。和现有的 `fill()` 不同：`fill` 是"这个操作现在可不可用"
（给菜单置灰用），`validate` 是"这次调用的参数能不能安全执行"，并且可以**规范化
参数**（比如相对路径补全成绝对路径、目标名去重）。

不通过时返回 `{ enabled: false, why: '目标已存在，会覆盖' }` —— 拒绝的理由是给用户
和模型读的句子，不是错误码。

### preview(args, ctx) → Promise<ActionPreview>

**执行后会长什么样。不碰磁盘。**

```ts
interface ActionPreview {
  /** 会发生的改动，一条一个路径。 */
  changes: PreviewChange[]
  /** 需要用户注意的后果（覆盖、丢最后一份副本…），人话。 */
  warnings: string[]
  /** 预演不出来时说明原因 —— 不能假装"没问题"。 */
  unavailable?: string
}

type PreviewChange =
  | { kind: 'create'; path: string }
  | { kind: 'delete'; path: string; size?: number }
  | { kind: 'move'; from: string; to: string }
  | { kind: 'rename'; from: string; to: string }
  | { kind: 'overwrite'; path: string; size?: number; replacedSize?: number }
```

### run(args, ctx) → ActionResult

真执行。执行前**重新校验一次**（信任的是结果，不是预演时的快照），执行后把实际
结果和预演比对，有偏差就如实报告。

## 界面

确认卡从「一句话 + 三个按钮」变成「一句话 + 结果清单 + 三个按钮」：

```
┌────────────────────────────────────────────┐
│ 这个操作会移动 3 个文件                     │
│                                            │
│   photos/IMG_001.jpg → 2024/01/IMG_001.jpg │
│   photos/IMG_002.jpg → 2024/01/IMG_002.jpg │
│   photos/IMG_003.jpg → 2024/01/IMG_003.jpg │
│                                            │
│ ⚠ 目标目录已存在 IMG_001.jpg，会被覆盖      │
│                                            │
│ [取消]  [只这一次]  [这个文件夹 · 30 分钟]  │
└────────────────────────────────────────────┘
```

要点：
- **改动逐条列出**，不是"3 个文件"
- **警告单独一段**，带 ⚠，不混在正文里
- 预演失败时**如实说「无法预演」并说明原因**，不能显示空清单装作没事
- 超过 20 条时显示前 20 条 + 「还有 N 条」

## 执行后的偏差报告

```ts
interface ActionResult {
  // ... 现有字段
  /** 实际结果和预演不一致时的说明。空 = 完全一致。 */
  divergence?: string[]
}
```

什么时候会偏差：预演到执行之间文件被别的程序改了、磁盘满、权限变了。
**偏差不是失败**——操作可能已经成功，但和用户看到的不是一回事，必须说出来。

## 验收

### 机器验收（`tools/verify-ops-preview.mjs`）

1. `preview` 对 move/rename/delete/newFolder 各给出正确的 changes
2. **preview 不写盘**：调用前后目录的 mtime、文件数、哈希全都不变
3. 目标已存在时 preview 给出 `overwrite` + warning
4. validate 拒绝时给出人话理由
5. 执行后实际情况与 preview 一致时 `divergence` 为空
6. 故意制造偏差（预演后偷偷改文件）时 `divergence` 非空且说明清楚
7. 空清单 + 有 warnings 的情况不会让对话框显示"没有改动"
8. UI：确认卡真的渲染出改动清单和警告

### 用户维度验收（`tools/verify-user-journey.mjs`）

按真实使用路径走一遍，不测函数测体验：

1. **整理文件夹**：选 3 个文件 → 右键移动 → 看到逐条清单 → 确认 → 文件真的到位
2. **覆盖警告**：目标有同名文件 → 卡片上出现 ⚠ 且说明会覆盖 → 取消不产生任何改动
3. **AI 操作**：让助手提议一次批量移动 → 卡片显示的清单和最终结果一致
4. **偏差**：预演后手工改一个目标文件 → 执行 → 界面报告"结果和预览不一致"

## 实现说明（P0-1）

- **实现位置**：`src/core/actions.ts` 里四个操作的 `validate`/`preview`；预演只调用
  `core/fs-bridge.ts` 的 `listDirectory` / `statEntry`（只读 IPC），没有任何写路径。
- **预演快照的传递**：`applyAction` 在请求授权**之前**算好 `preview`，作为
  `PendingConfirm.preview` 交给确认卡；执行后拿**同一份快照**和实际 `data.changes`
  比对，所以"用户看到的"和"被举报偏差的"永远是同一件事。`state/store.ts` 不需要改：
  它把请求字段原样展开到 `pendingConfirm`，字段类型由 `src/core/contract.ts` 的模块扩展补上。
- **validate 的时序**：授权闸门仍在 validate 之前（保持"先问你同不同意这个分组，再说
  这组参数有没有问题"的既有交互，也避免 `file.delete {}` 这类无参调用不再弹卡）。
  参数驱动的调用（助手 / MCP）在执行前一定重新校验；界面自己会弹输入框的动作
  （移动的目标框、批量重命名对话框）在这层放行，交给原界面流程。
- **覆盖语义**：现有的 `fs-service` 对同名目标是**拒绝**而不是静默覆盖。所以预演仍然给出
  `overwrite` 变化（这是"目标已存在"的事实），但警告写的是"不会覆盖，执行会被拒绝"，
  不谎称会覆盖。若以后后端改成真正的覆盖，只需改警告措辞与 `replacedSize` 语义。
- **偏差的界面**：`ActionResult.divergence` 由 App 用 toast 如实显示（"结果和预览不一致：…"），
  MCP 的 `weave_run_action` 也会把 `divergence` 原样带回给调用方。
- **样式的边界**：`src/styles/app.css` 不在这次写作用域内，确认卡的新区块用行内样式 +
  语义 class（`.confirm__changes` / `.confirm__change` / `.confirm__warnings` /
  `.confirm__warning`），只差一份 CSS 就能和设计稿对齐。

