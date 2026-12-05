// 目录对比与文本差异。
//
// 两个能力都只读，都是交互动作，所以第一原则是"不能卡死"：目录走不完就截断、
// 文件太大就拒绝，而不是让 UI 等一个永远不会结束的 Promise。
//
// 分层判断（目录）：
//   只有一侧有 → left-only / right-only
//   两侧都有、size 不同 → different-size（内容长度变了，这是最强的信号）
//   size 相同、mtime 不同 → newer-left / newer-right
//   其余 → same
// 特意不把 size 与 mtime 合成一个"changed"：UI 需要说得出到底哪里不一样，而且
// size 不同时 mtime 的新旧没有意义（谁会真的关心"大的那个更新"）。
//
// 文本差异用行级 LCS（Hirschberg 线性空间），5000 行 / 1MB 上限。
// 二进制判定：前 8KB 出现 NUL 即视为二进制，与 search-service 的嗅探口径一致。
//
// 本文件是纯 Node（不 require('electron')）：两条路径都先过 fs-service 的
// resolveSafe，而 verify-compare.mjs 需要脱离桌面壳直接跑。
//
// 本文件的所有错误都以值返回（ok:false + reason），不抛异常：对比失败应该让面板
// 显示原因，而不是让 IPC 调用方收到一个读不懂的 rejection。

const fsp = require('node:fs/promises')
const path = require('node:path')
const fsService = require('./fs-service.cjs')
// 目录黑名单复用搜索/摄入那一套：同一次产品里"哪些目录不值得走"只能有一个答案，
// 否则对比结果、搜索命中、知识库索引会因为三套黑名单而对不上。
const { SKIP_DIRS } = require('./search-service.cjs')

const DEFAULTS = {
  // 交互对比只到 12 层：再深的目录（构建产物、依赖包）通常不是用户要对比的东西。
  maxDepth: 12,
  // 5000 条已是人眼无法一次消化的量；继续走只会让 IPC 返回一个巨大对象。
  maxEntries: 5000,
  // 条目上限之外再加一个目录数上限：空目录树可以极深极宽但文件很少，
  // 只卡文件数拦不住它。
  maxDirs: 2000,
  // mtime 容差：复制/解压出来的两棵树常常差几毫秒，把它报成"更新"是噪声。
  // 1 秒以内视为同一时刻；真正有兴趣的新旧差异都比这个大得多。
  mtimeToleranceMs: 1000,
  // 单文件 1MB / 5000 行的上限：行级 LCS 是 O(n*m)，超过这个量级就不该在
  // 面板里同步算。
  maxTextBytes: 1_000_000,
  maxTextLines: 5000,
  // 前 8KB 有 NUL 即视为二进制。
  binarySniff: 8192,
}

const STATUS = {
  SAME: 'same',
  LEFT_ONLY: 'left-only',
  RIGHT_ONLY: 'right-only',
  NEWER_LEFT: 'newer-left',
  NEWER_RIGHT: 'newer-right',
  DIFFERENT_SIZE: 'different-size',
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function relative(root, full) {
  return path.relative(root, full).split(path.sep).join('/')
}

/** 递归遍历一侧目录，得到相对路径 → { size, mtime }。不跟随符号链接。 */
async function readTree(root, limits) {
  const files = new Map()
  const errors = []
  let truncated = false
  let truncatedReason = null
  let dirs = 0

  // 显式栈而不是递归：深度上限保证了不会爆栈，但显式栈让"截断"能立刻停下。
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length) {
    const { dir, depth } = stack.pop()
    if (truncated) break

    dirs += 1
    if (dirs > limits.maxDirs) {
      truncated = true
      truncatedReason = truncatedReason ?? 'dir-cap'
      break
    }

    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch (error) {
      // 一个读不了的子目录不该让整次对比失败：记下来，跳过，界面可以提示。
      errors.push({ dir, error: error.message })
      continue
    }
    // 排序：同样的两棵树必须产出同样的条目顺序，截图与测试才有稳定基准。
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))

    for (const entry of entries) {
      if (truncated) break
      // 符号链接可能指向根之外、成环，或指向 OneDrive 的占位条目：报告但不跟随。
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
        if (depth + 1 > limits.maxDepth) {
          truncated = true
          truncatedReason = truncatedReason ?? 'depth-cap'
          continue
        }
        stack.push({ dir: full, depth: depth + 1 })
        continue
      }

      if (!entry.isFile()) continue
      if (files.size >= limits.maxEntries) {
        truncated = true
        truncatedReason = truncatedReason ?? 'entry-cap'
        break
      }

      let stat
      try {
        stat = await fsp.stat(full)
      } catch (error) {
        errors.push({ path: full, error: error.message })
        continue
      }
      files.set(relative(root, full), { size: stat.size, mtime: stat.mtimeMs })
    }
  }

  return { files, errors, truncated, truncatedReason, dirs }
}

/** 单条目的状态判定。大小优先，mtime 只在大小相同时才有发言权。 */
function compareStats(leftStat, rightStat, tolerance) {
  if (!rightStat) return STATUS.LEFT_ONLY
  if (!leftStat) return STATUS.RIGHT_ONLY
  if (leftStat.size !== rightStat.size) return STATUS.DIFFERENT_SIZE
  const delta = leftStat.mtime - rightStat.mtime
  if (delta > tolerance) return STATUS.NEWER_LEFT
  if (delta < -tolerance) return STATUS.NEWER_RIGHT
  return STATUS.SAME
}

/**
 * 对比两个目录。
 *
 * @param {string} left
 * @param {string} right
 * @param {{ maxDepth?: number, maxEntries?: number, mtimeToleranceMs?: number }} [options]
 */
async function compareDirs(left, right, options = {}) {
  const limits = {
    maxDepth: clampInt(options.maxDepth, 1, 64, DEFAULTS.maxDepth),
    maxEntries: clampInt(options.maxEntries, 1, DEFAULTS.maxEntries, DEFAULTS.maxEntries),
    maxDirs: clampInt(options.maxDirs, 1, 200_000, DEFAULTS.maxDirs),
    mtimeToleranceMs: clampInt(options.mtimeToleranceMs, 0, 86_400_000, DEFAULTS.mtimeToleranceMs),
  }

  const leftSafe = fsService.resolveSafe(left)
  if (!leftSafe.ok) return { ok: false, side: 'left', error: leftSafe.reason, path: leftSafe.path }
  const rightSafe = fsService.resolveSafe(right)
  if (!rightSafe.ok) return { ok: false, side: 'right', error: rightSafe.reason, path: rightSafe.path }

  let leftStat
  let rightStat
  try {
    leftStat = await fsp.stat(leftSafe.path)
  } catch (error) {
    return { ok: false, side: 'left', error: error.message, path: leftSafe.path }
  }
  try {
    rightStat = await fsp.stat(rightSafe.path)
  } catch (error) {
    return { ok: false, side: 'right', error: error.message, path: rightSafe.path }
  }
  if (!leftStat.isDirectory()) {
    return { ok: false, side: 'left', error: '左侧不是目录', path: leftSafe.path }
  }
  if (!rightStat.isDirectory()) {
    return { ok: false, side: 'right', error: '右侧不是目录', path: rightSafe.path }
  }

  const startedAt = Date.now()
  const [leftTree, rightTree] = await Promise.all([readTree(leftSafe.path, limits), readTree(rightSafe.path, limits)])

  const paths = new Set([...leftTree.files.keys(), ...rightTree.files.keys()])
  const entries = []
  const summary = { same: 0, leftOnly: 0, rightOnly: 0, differ: 0, total: 0 }

  for (const entryPath of paths) {
    const leftEntry = leftTree.files.get(entryPath)
    const rightEntry = rightTree.files.get(entryPath)
    const status = compareStats(leftEntry, rightEntry, limits.mtimeToleranceMs)
    entries.push({
      path: entryPath,
      status,
      // 附带两侧的 size/mtime，界面不用为了一行再请求一次 stat。
      ...(leftEntry ? { left: { size: leftEntry.size, modified: leftEntry.mtime } } : {}),
      ...(rightEntry ? { right: { size: rightEntry.size, modified: rightEntry.mtime } } : {}),
    })

    summary.total += 1
    if (status === STATUS.SAME) summary.same += 1
    else if (status === STATUS.LEFT_ONLY) summary.leftOnly += 1
    else if (status === STATUS.RIGHT_ONLY) summary.rightOnly += 1
    else summary.differ += 1
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const truncated = leftTree.truncated || rightTree.truncated
  return {
    ok: true,
    left: { path: leftSafe.path, scanned: leftTree.files.size },
    right: { path: rightSafe.path, scanned: rightTree.files.size },
    entries,
    summary,
    // 截断时条目集合不完整：界面要提示"还有更多没对比"，而不是让用户以为两棵树一样。
    truncated,
    ...(truncated
      ? {
          truncatedReason:
            leftTree.truncatedReason === 'entry-cap' || rightTree.truncatedReason === 'entry-cap'
              ? 'entry-cap'
              : (leftTree.truncatedReason ?? rightTree.truncatedReason),
        }
      : {}),
    unreadable: leftTree.errors.length + rightTree.errors.length,
    durationMs: Date.now() - startedAt,
    maxDepth: limits.maxDepth,
    maxEntries: limits.maxEntries,
  }
}

/* ---------------------------------------------------------------------------
 * 文本差异
 * ------------------------------------------------------------------------- */

/** 去掉 UTF-8 BOM；其余编码按 UTF-8 读。GB18030 的猜测留给搜索层，这里不重复。 */
function decodeText(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8')
  }
  return buffer.toString('utf8')
}

/** 前 8KB 有 NUL 就是二进制。 */
function looksBinary(buffer, sniff) {
  const limit = Math.min(buffer.length, sniff)
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true
  }
  return false
}

/** 拆行：统一 CRLF，末尾换行不额外算一行空内容。 */
function splitLines(text) {
  if (!text) return []
  const parts = text.replace(/\r\n/g, '\n').split('\n')
  if (parts.length && parts[parts.length - 1] === '') parts.pop()
  return parts
}

/** 读一侧文本文件并做全部前置检查；失败以 { ok:false, reason } 返回。 */
async function readTextSide(target, limits) {
  const safe = fsService.resolveSafe(target)
  if (!safe.ok) return { ok: false, reason: 'not-allowed', error: safe.reason, path: safe.path }

  let stat
  try {
    stat = await fsp.stat(safe.path)
  } catch (error) {
    return { ok: false, reason: 'not-found', error: error.message, path: safe.path }
  }
  if (!stat.isFile()) return { ok: false, reason: 'not-a-file', error: '不是普通文件', path: safe.path }
  if (stat.size > limits.maxTextBytes) {
    return {
      ok: false,
      reason: 'too-large',
      error: `文件超过 ${Math.round(limits.maxTextBytes / (1024 * 1024))}MB，暂不做文本差异`,
      path: safe.path,
      size: stat.size,
    }
  }

  let buffer
  try {
    buffer = await fsp.readFile(safe.path)
  } catch (error) {
    return { ok: false, reason: 'not-found', error: error.message, path: safe.path }
  }
  if (looksBinary(buffer, limits.binarySniff)) {
    return { ok: false, reason: 'not-text', error: '二进制文件不做文本差异', path: safe.path, size: stat.size }
  }

  const lines = splitLines(decodeText(buffer))
  if (lines.length > limits.maxTextLines) {
    return {
      ok: false,
      reason: 'too-long',
      error: `文件超过 ${limits.maxTextLines} 行，暂不做文本差异`,
      path: safe.path,
      size: stat.size,
      lines: lines.length,
    }
  }
  return { ok: true, path: safe.path, size: stat.size, lines }
}

/* ---------------------------------------------------------------------------
 * 行级 LCS：Hirschberg 线性空间算法
 *
 * 为什么不用 n*m 的 DP 表：5000 行 × 5000 行 = 2500 万个格子，一张 Uint32 表就是
 * 100MB，面板里点一下文件就吃掉一百兆内存不可接受。Hirschberg 用两行滚动数组
 * 在 O(min(n,m)) 空间里重建 LCS，时间仍是 O(n*m)——对 5000 行上限完全够用。
 *
 * 先剥公共前缀/后缀是廉价且极有效的剪枝："改了几行"的真实文件，剥完之后中段
 * 往往只有几十行，DP 立刻从 2500 万格降到几千格。
 * ------------------------------------------------------------------------- */

/** LCS(a[a0..a1), b[b0..b0+k))，k 从 0 到 m。返回值长度 m+1。 */
function lcsPrefixLengths(a, a0, a1, b, b0, b1) {
  const m = b1 - b0
  let prev = new Uint32Array(m + 1)
  let cur = new Uint32Array(m + 1)
  for (let i = a0; i < a1; i += 1) {
    const line = a[i]
    cur[0] = 0
    for (let k = 1; k <= m; k += 1) {
      if (b[b0 + k - 1] === line) cur[k] = prev[k - 1] + 1
      else cur[k] = prev[k] >= cur[k - 1] ? prev[k] : cur[k - 1]
    }
    const swap = prev
    prev = cur
    cur = swap
  }
  return prev
}

/** LCS(a[a0..a1), b[b1-k..b1))，k 从 0 到 m。返回值长度 m+1。 */
function lcsSuffixLengths(a, a0, a1, b, b0, b1) {
  const m = b1 - b0
  let prev = new Uint32Array(m + 1)
  let cur = new Uint32Array(m + 1)
  for (let i = a1 - 1; i >= a0; i -= 1) {
    const line = a[i]
    cur[0] = 0
    for (let k = 1; k <= m; k += 1) {
      if (b[b1 - k] === line) cur[k] = prev[k - 1] + 1
      else cur[k] = prev[k] >= cur[k - 1] ? prev[k] : cur[k - 1]
    }
    const swap = prev
    prev = cur
    cur = swap
  }
  return prev
}

/** 递归求中段 LCS 的匹配下标对；结果按两侧下标都递增的顺序 push 进 out。 */
function hirschberg(a, aStart, aEnd, b, bStart, bEnd, out) {
  const n = aEnd - aStart
  const m = bEnd - bStart
  if (n === 0 || m === 0) return
  if (n === 1) {
    const line = a[aStart]
    for (let j = bStart; j < bEnd; j += 1) {
      if (b[j] === line) {
        out.push([aStart, j])
        return
      }
    }
    return
  }

  const mid = aStart + (n >> 1)
  const forward = lcsPrefixLengths(a, aStart, mid, b, bStart, bEnd)
  const backward = lcsSuffixLengths(a, mid, aEnd, b, bStart, bEnd)

  let bestSplit = bStart
  let bestScore = -1
  for (let j = bStart; j <= bEnd; j += 1) {
    // forward[j-bStart] = LCS(左半, b[bStart..j))；
    // backward[bEnd-j]  = LCS(右半, b[j..bEnd))。
    const score = forward[j - bStart] + backward[bEnd - j]
    if (score > bestScore) {
      bestScore = score
      bestSplit = j
    }
  }

  hirschberg(a, aStart, mid, b, bStart, bestSplit, out)
  hirschberg(a, mid, aEnd, b, bestSplit, bEnd, out)
}

/** 两侧行数组的 LCS 匹配下标对，按 a、b 下标递增。 */
function lcsPairs(a, b) {
  const pairs = []
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0) return pairs

  const limit = Math.min(n, m)
  let prefix = 0
  while (prefix < limit && a[prefix] === b[prefix]) prefix += 1
  for (let i = 0; i < prefix; i += 1) pairs.push([i, i])

  let suffix = 0
  while (suffix < limit - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix += 1

  const middle = []
  hirschberg(a, prefix, n - suffix, b, prefix, m - suffix, middle)
  for (const pair of middle) pairs.push(pair)
  for (let k = 1; k <= suffix; k += 1) pairs.push([n - k, m - k])
  return pairs
}

/** 把 LCS 匹配对展开成逐行的 equal / remove / add 操作序列。 */
function buildOps(a, b, pairs) {
  const ops = []
  let ai = 0
  let bi = 0

  for (const [matchA, matchB] of pairs) {
    while (ai < matchA) {
      ops.push({ type: 'remove', line: a[ai] })
      ai += 1
    }
    while (bi < matchB) {
      ops.push({ type: 'add', line: b[bi] })
      bi += 1
    }
    ops.push({ type: 'equal', line: a[ai] })
    ai = matchA + 1
    bi = matchB + 1
  }

  while (ai < a.length) {
    ops.push({ type: 'remove', line: a[ai] })
    ai += 1
  }
  while (bi < b.length) {
    ops.push({ type: 'add', line: b[bi] })
    bi += 1
  }
  return ops
}

/** 连续同类操作并成一个 hunk：界面按块渲染，比逐行数组好处理。 */
function groupOps(ops) {
  const hunks = []
  for (const op of ops) {
    const last = hunks[hunks.length - 1]
    if (last && last.type === op.type) last.lines.push(op.line)
    else hunks.push({ type: op.type, lines: [op.line] })
  }
  return hunks
}

/**
 * 两个文本文件的差异。
 *
 * @param {string} leftPath
 * @param {string} rightPath
 * @param {{ maxTextBytes?: number, maxTextLines?: number }} [options]
 */
async function diffText(leftPath, rightPath, options = {}) {
  const limits = {
    maxTextBytes: clampInt(options.maxTextBytes, 1, 64 * 1024 * 1024, DEFAULTS.maxTextBytes),
    maxTextLines: clampInt(options.maxTextLines, 1, 200_000, DEFAULTS.maxTextLines),
    binarySniff: DEFAULTS.binarySniff,
  }

  const startedAt = Date.now()
  const left = await readTextSide(leftPath, limits)
  if (!left.ok) {
    return { ok: false, side: 'left', reason: left.reason, error: left.error, path: left.path }
  }
  const right = await readTextSide(rightPath, limits)
  if (!right.ok) {
    return { ok: false, side: 'right', reason: right.reason, error: right.error, path: right.path }
  }

  const pairs = lcsPairs(left.lines, right.lines)
  const ops = buildOps(left.lines, right.lines, pairs)
  const hunks = groupOps(ops)

  let added = 0
  let removed = 0
  let equal = 0
  for (const op of ops) {
    if (op.type === 'add') added += 1
    else if (op.type === 'remove') removed += 1
    else equal += 1
  }

  return {
    ok: true,
    left: { path: left.path, lines: left.lines.length, size: left.size },
    right: { path: right.path, lines: right.lines.length, size: right.size },
    hunks,
    stats: {
      added,
      removed,
      // 相同（匹配）的行数。三条恒等式由它兜底：
      //   equal + removed = 左侧行数；equal + added = 右侧行数。
      equal,
      linesLeft: left.lines.length,
      linesRight: right.lines.length,
    },
    identical: added === 0 && removed === 0,
    durationMs: Date.now() - startedAt,
  }
}

module.exports = {
  compareDirs,
  diffText,
  // 导出判定用的常量与默认值：UI 与测试都不应该各自复制一份字符串。
  STATUS,
  DEFAULTS,
  SKIP_DIRS,
}
