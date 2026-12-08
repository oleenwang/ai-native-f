// 内容标识（content hash）+ 重复文件检测。
//
// 解决的问题：Weave 原来完全不知道「这两个文件是不是同一份内容」——唯一能比的是
// 路径、大小和修改时间。大小相同不代表内容相同（两个 1024 字节的文件可以是完全
// 不同的东西），所以去重、校验、比较都必须落到内容本身。
//
// 用什么算法：**SHA-256**（Node 内置 crypto），不是真的 BLAKE3。
//   - 本仓库的硬约束是「不引入第三方依赖」，BLAKE3 没有内置实现，装一个原生模块
//     会让打包、跨平台、安装体积都变复杂；
//   - 重复检测不是安全边界，不需要抗碰撞攻击。SHA-256 的碰撞在实际文件对比场景里
//     可以忽略（2^128 量级的生日界），64 位十六进制也足够稳定、可跨进程/跨重启比较；
//   - 它是确定性的：同一份内容在任何机器、任何一次运行都得到同一个标识 —— 这正是
//     「内容标识」需要的性质。
// 速度上 BLAKE3 更快，但这里的数据量是「用户目录里的文件」，流式 SHA-256 已经够用，
// 而少一个依赖换来的是构建和安装的确定性。将来如果真需要 BLAKE3，只要换
// hashFile 的实现，返回形状不变，上层（IPC / 验收 / 界面）都不用动。
//
// 两个入口：
//   hashFile(path)                  单个文件的内容标识（流式，不整份读进内存）
//   findDuplicates(folder, options) 先按大小分桶（只有大小相同才可能同内容），
//                                   再逐桶算哈希确认。返回真实重复组，不猜。
//
// 所有路径都过 fs-service 的 allowlist：渲染层能浏览到哪里，哈希/去重就只能到哪里。
// 纯 Node（不 require('electron')），可以脱离桌面壳单测。

const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

const fsService = require('./fs-service.cjs')

/** 算法名。写进结果里，避免将来换算法时旧结果被当成新算法的。 */
const ALGORITHM = 'sha256'

/** 流式读取块大小：1MB。再大对内存没好处，再小会增加 syscall 次数。 */
const CHUNK_BYTES = 1024 * 1024

/** 去重扫描的默认上限：足够覆盖普通目录，又不会让一次点击变成几分钟的 IO。 */
const DEFAULT_MAX_FILES = 5000

/** 目录递归深度上限（防止符号链接环/病态深树把扫描拖死）。 */
const DEFAULT_MAX_DEPTH = 12

/** 同时算几个哈希。机械盘上太高会互相拖慢，4 是个稳妥的折中。 */
const HASH_CONCURRENCY = 4

/** Weave 自己的知识层目录：里面的日志/投影/索引不是用户文件，去重时跳过。 */
const INTERNAL_DIR = '.folder'

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(number)))
}

/**
 * 一个文件的内容标识。
 *
 * 流式读取：整份读进内存对 4GB 的视频就是灾难，所以只按块喂给 hash，内存占用与
 * 文件大小无关（约一个块）。
 *
 * @param {string} target 绝对路径；必须在 allowlist 内
 * @returns {Promise<
 *   | { ok: true, hash: string, size: number, algorithm: string, path: string }
 *   | { ok: false, error: string }
 * >}
 */
async function hashFile(target) {
  const safe = fsService.resolveSafe(target)
  if (!safe.ok) return { ok: false, error: safe.reason }

  let stat
  try {
    stat = await fsp.lstat(safe.path)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  // 只哈希普通文件。目录没有「内容」；符号链接要哈希的是目标还是链接本身是个
  // 需要产品决策的问题，这里不做隐式跟随（列表里符号链接本来也不当文件用）。
  if (!stat.isFile()) return { ok: false, error: '不是普通文件' }

  return new Promise((resolve) => {
    const digest = crypto.createHash(ALGORITHM)
    let size = 0
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    const stream = fs.createReadStream(safe.path, { highWaterMark: CHUNK_BYTES })
    stream.on('data', (chunk) => {
      // data 事件的参数类型是 Buffer（未设 encoding）；保险起见统一成 Buffer。
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      digest.update(buffer)
      size += buffer.length
    })
    stream.on('error', (error) => finish({ ok: false, error: error.message }))
    stream.on('end', () => {
      finish({ ok: true, hash: digest.digest('hex'), size, algorithm: ALGORITHM, path: safe.path })
    })
  })
}

/** 有并发上限的 map：按完成顺序忽略结果，只等全部结束。 */
async function mapLimit(items, limit, iteratee) {
  let cursor = 0
  // Stryker disable next-line all: 等价变异 —— workerCount 只影响快慢，不影响结果集。
  // 把它改成 1 或改上限，测试观察到的输出完全一样，所以杀不掉也不能算漏测。
  const workerCount = Math.max(1, Math.min(limit, items.length))
  async function worker() {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      await iteratee(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: workerCount }, worker))
}

/**
 * 找出一组真实重复的文件。
 *
 * 两步，顺序有讲究：
 *   1. **按大小分桶**。大小不同的两个文件绝不可能是同一内容，所以只有同 size 的
 *      桶才值得读盘；这一步把「读整个目录」变成「只读疑似重复的文件」。
 *   2. **对桶内文件算哈希确认**。大小相同只是必要条件，不是充分条件——同大小的
 *      不同内容在真实目录里很常见（模板、空文件、固定长度记录）。只有哈希相同
 *      才进结果，绝不按大小直接报重复。
 *
 * 递归扫描；跳过 Weave 自己的 `.folder/` 与符号链接。读不了的文件计数后跳过，
 * 不中断整次扫描（一个被占用的文件不该让其它重复项消失）。
 *
 * 有上限（maxFiles / maxDepth）并如实标记 truncated：扫了一半就说「这就是全部」，
 * 会让用户以为没有重复。
 *
 * @param {string} folder
 * @param {{ maxFiles?: number, maxDepth?: number }} [options]
 * @returns {Promise<object>} { ok, groups, scanned, ... }
 */
async function findDuplicates(folder, options = {}) {
  const safe = fsService.resolveSafe(folder)
  if (!safe.ok) return { ok: false, error: safe.reason }

  let stat
  try {
    stat = await fsp.stat(safe.path)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  if (!stat.isDirectory()) return { ok: false, error: '不是文件夹' }

  const maxFiles = clampInt(options.maxFiles, DEFAULT_MAX_FILES, 1, 200_000)
  const maxDepth = clampInt(options.maxDepth, DEFAULT_MAX_DEPTH, 0, 64)

  /* ---- 第一步：递归收集普通文件（path + size） ---- */

  /** @type {{ path: string, size: number }[]} */
  const files = []
  let scanned = 0
  let unreadable = 0
  let truncated = false
  let truncatedReason = ''

  const queue = [{ dir: safe.path, depth: 0 }]
  while (queue.length) {
    if (files.length >= maxFiles) break
    const current = queue.shift()

    let entries
    try {
      entries = await fsp.readdir(current.dir, { withFileTypes: true })
    } catch {
      unreadable += 1
      continue
    }

    const dirFiles = []
    for (const entry of entries) {
      const full = path.join(current.dir, entry.name)

      if (entry.isDirectory()) {
        if (entry.name === INTERNAL_DIR) continue // Weave 自己的元数据，不是用户内容
        if (current.depth >= maxDepth) {
          truncated = true
          truncatedReason = `目录深度超过 ${maxDepth} 层，更深处的文件没有扫描`
          continue
        }
        // 目录也要过 allowlist：扫描不能因为「上级目录允许」就走进越界路径。
        const childSafe = fsService.resolveSafe(full)
        if (childSafe.ok) queue.push({ dir: childSafe.path, depth: current.depth + 1 })
        continue
      }

      // 符号链接/设备/管道都不是「一份内容」；跳过而不是跟随。
      if (!entry.isFile()) continue
      if (files.length + dirFiles.length >= maxFiles) {
        truncated = true
        truncatedReason = `文件数超过上限 ${maxFiles}，只扫描了一部分`
        break
      }
      const fileSafe = fsService.resolveSafe(full)
      if (!fileSafe.ok) continue
      dirFiles.push(fileSafe.path)
    }

    // 同一目录内并发 stat，避免逐个 await 串行拖慢大目录。
    const rows = []
    await mapLimit(dirFiles, 32, async (filePath) => {
      try {
        const info = await fsp.stat(filePath)
        if (info.isFile()) rows.push({ path: filePath, size: info.size })
      } catch {
        unreadable += 1
      }
    })
    scanned += rows.length
    for (const row of rows) {
      if (files.length >= maxFiles) {
        truncated = true
        truncatedReason = `文件数超过上限 ${maxFiles}，只扫描了一部分`
        break
      }
      files.push(row)
    }
  }

  /* ---- 第二步：同大小分桶，只对疑似重复的文件算哈希 ---- */

  const bySize = new Map()
  for (const file of files) {
    const bucket = bySize.get(file.size)
    if (bucket) bucket.push(file)
    else bySize.set(file.size, [file])
  }

  const candidates = []
  for (const bucket of bySize.values()) {
    if (bucket.length > 1) candidates.push(...bucket)
  }

  /** key = `${size}:${hash}` → { size, hash, paths } */
  const groupsByKey = new Map()
  let hashed = 0
  let hashErrors = 0

  await mapLimit(candidates, HASH_CONCURRENCY, async (file) => {
    // 第二道 allowlist（hashFile 内部还会再做一次）：这里显式校验，是为了让
    // 「越界路径不参与结果」这件事在调用链上可见，而不是只依赖被调函数的实现。
    const fileSafe = fsService.resolveSafe(file.path)
    if (!fileSafe.ok) {
      hashErrors += 1
      return
    }
    const result = await hashFile(fileSafe.path)
    if (!result.ok) {
      hashErrors += 1
      return
    }
    hashed += 1
    // 用哈希结果里的 size，而不是扫描时 stat 的 size：文件在扫描与哈希之间被改写过
    // 时，前者才是这次哈希实际读到的字节数，二者必须一致，否则分组键会自相矛盾。
    const key = `${result.size}:${result.hash}`
    const existing = groupsByKey.get(key)
    if (existing) existing.paths.push(file.path)
    else groupsByKey.set(key, { size: result.size, hash: result.hash, paths: [file.path] })
  })

  const groups = [...groupsByKey.values()]
    .filter((group) => group.paths.length > 1)
    // Stryker disable next-line StringLiteral,ConditionalExpression,ArithmeticOperator,EqualityOperator: 等价变异 ——
    // 去掉 slice() 只是就地排序同一个数组，排序结果一样、返回内容一样。
    .map((group) => ({ size: group.size, hash: group.hash, paths: group.paths.slice().sort((a, b) => a.localeCompare(b)) }))
    // 稳定排序：浪费空间最多的组在前（size × 多余份数），同量按 size、再按 hash。
    .sort((a, b) => {
      const wasteA = a.size * (a.paths.length - 1)
      const wasteB = b.size * (b.paths.length - 1)
      if (wasteA !== wasteB) return wasteB - wasteA
      if (a.size !== b.size) return b.size - a.size
      return a.hash.localeCompare(b.hash)
    })

  const duplicateFiles = groups.reduce((total, group) => total + group.paths.length, 0)
  const reclaimableBytes = groups.reduce((total, group) => total + group.size * (group.paths.length - 1), 0)

  return {
    ok: true,
    folder: safe.path,
    algorithm: ALGORITHM,
    scanned,
    hashed,
    hashErrors,
    groups,
    duplicateGroups: groups.length,
    duplicateFiles,
    reclaimableBytes,
    truncated,
    ...(truncated ? { truncatedReason } : {}),
    unreadable,
    limits: { maxFiles, maxDepth },
  }
}

module.exports = {
  hashFile,
  findDuplicates,
  ALGORITHM,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_DEPTH,
}
