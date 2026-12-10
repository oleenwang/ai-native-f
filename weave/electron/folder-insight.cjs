// 文件夹画像：让 AI 能"看懂"一个文件夹，而不只是列出它的文件。
//
// 动机来自 Spacedrive 的白皮书里那句判断：
//   "完全、最新鲜的文件索引构成 AI agent 的 world model，
//    让 AI 从'被动执行文件操作'变成'主动协作式管理'。"
//
// 我们已有 12 个 folder 工具，但它们都是**给 AI 用的读写接口**：
// 建库、记事件、检索、扫描。缺的是**理解层** —— AI 拿到一个文件夹，
// 应该能立刻知道"这里有什么、多大、多乱、有没有重复"，而不是自己去猜。
//
// 所以这里提供三件事：
//   profile()  —— 画像：类型分布、大小、层级、活跃度
//   duplicates() —— 重复文件：同内容不同名字（浪费空间，也是整理的第一件事）
//   suggest()  —— 整理建议：只给方案，不动手
//
// 纯 Node、不含 electron 依赖，所以能单独测。

const fs = require('node:fs')
const path = require('node:path')

/** 跳过这些目录：要么是应用自己的，要么是系统噪音。 */
const SKIP_DIRS = new Set(['.folder', '.git', 'node_modules', '.DS_Store', '$RECYCLE.BIN', 'System Volume Information'])

/** 文件类型分类。顺序有意义：先匹配的先生效。 */
const KINDS = [
  ['image', /\.(jpg|jpeg|png|gif|webp|avif|bmp|ico|tiff?|heic)$/i],
  ['video', /\.(mp4|mov|m4v|webm|mkv|avi|wmv|flv)$/i],
  ['audio', /\.(mp3|wav|flac|ogg|oga|m4a|aac|wma)$/i],
  ['document', /\.(docx?|pdf|epub|rtf|odt|pages)$/i],
  ['spreadsheet', /\.(xlsx?|csv|tsv|ods|numbers)$/i],
  ['markdown', /\.(md|markdown|mdx)$/i],
  ['code', /\.(js|mjs|cjs|ts|tsx|jsx|py|rs|go|java|c|cc|cpp|h|hpp|cs|rb|php|sh|ps1|bat|cmd|css|scss|less|sql|vue|svelte)$/i],
  ['archive', /\.(zip|7z|rar|tar|gz|tgz|bz2|xz)$/i],
  ['executable', /\.(exe|msi|dll|so|dylib|app|deb|rpm)$/i],
  ['text', /\.(txt|log|json|xml|yaml|yml|toml|ini)$/i],
]

function kindOf(name) {
  for (const [kind, pattern] of KINDS) if (pattern.test(name)) return kind
  return 'other'
}

/**
 * 遍历一个目录树。
 *
 * @param {string} root
 * @param {{ maxDepth?: number, maxEntries?: number, includeHidden?: boolean }} [options]
 */
function walk(root, options = {}) {
  const maxDepth = options.maxDepth ?? 4
  const maxEntries = options.maxEntries ?? 20000
  const includeHidden = options.includeHidden ?? false
  const files = []
  const dirs = []
  let truncated = false

  const visit = (dir, depth) => {
    if (depth > maxDepth || files.length + dirs.length >= maxEntries) {
      truncated = true
      return
    }
    let items
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return // 权限不足 / 已被删除：跳过，不让整次分析失败
    }
    for (const item of items) {
      if (!includeHidden && item.name.startsWith('.')) continue
      if (SKIP_DIRS.has(item.name)) continue
      const full = path.join(dir, item.name)
      if (item.isDirectory()) {
        dirs.push({ path: full, name: item.name, depth })
        visit(full, depth + 1)
      } else if (item.isFile()) {
        let stat = null
        try {
          stat = fs.statSync(full)
        } catch {
          continue
        }
        files.push({
          path: full,
          name: item.name,
          dir,
          size: stat.size,
          modified: stat.mtimeMs,
          ext: path.extname(item.name).toLowerCase(),
          kind: kindOf(item.name),
        })
      }
    }
  }

  visit(root, 0)
  return { files, dirs, truncated }
}

/**
 * 文件夹画像。
 *
 * 返回的都是**可以直接据此决策**的数字：最大的文件在哪、哪个月在改、
 * 有多少是重复的。AI 不需要自己去数。
 */
function profile(folder, options = {}) {
  const started = Date.now()
  const { files, dirs, truncated } = walk(folder, options)

  const byKind = {}
  let totalSize = 0
  let oldest = null
  let newest = null
  const byExtension = {}

  for (const file of files) {
    byKind[file.kind] = (byKind[file.kind] ?? 0) + 1
    byExtension[file.ext || '(无扩展名)'] = (byExtension[file.ext || '(无扩展名)'] ?? 0) + 1
    totalSize += file.size
    if (!oldest || file.modified < oldest.modified) oldest = file
    if (!newest || file.modified > newest.modified) newest = file
  }

  // 目录深度：最多几层
  let maxDepth = 0
  for (const dir of dirs) if (dir.depth + 1 > maxDepth) maxDepth = dir.depth + 1

  // 体积最大的几个：AI 整理时最先看的就是这些
  const largest = [...files].sort((a, b) => b.size - a.size).slice(0, 5).map((file) => ({
    path: file.path,
    name: file.name,
    size: file.size,
    kind: file.kind,
  }))

  // 30 天内改过的比例：判断"这是活跃目录还是归档目录"
  const recentThreshold = Date.now() - 30 * 24 * 3600 * 1000
  const recentCount = files.filter((file) => file.modified >= recentThreshold).length

  // 扩展名集中度：全是 .tmp 说明是临时目录；全是 .jpg 说明是素材库
  const topExtensions = Object.entries(byExtension)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([ext, count]) => ({ ext, count }))

  const dupeInfo = duplicates(folder, { ...options, limit: 50 })

  return {
    folder,
    fileCount: files.length,
    dirCount: dirs.length,
    totalSize,
    maxDepth,
    truncated,
    byKind,
    topExtensions,
    largest,
    oldest: oldest ? { path: oldest.path, modified: oldest.modified } : null,
    newest: newest ? { path: newest.path, modified: newest.modified } : null,
    recentCount,
    recentRatio: files.length ? Number((recentCount / files.length).toFixed(3)) : 0,
    duplicateGroups: dupeInfo.groupCount,
    wastedBytes: dupeInfo.wastedBytes,
    elapsedMs: Date.now() - started,
  }
}

/**
 * 重复文件：内容一样但名字/位置不同。
 *
 * 按 size 分桶，只对同 size 的算哈希 —— 大目录里这样能省掉 99% 的哈希计算。
 */
function duplicates(folder, options = {}) {
  const limit = options.limit ?? 50
  const { files } = walk(folder, options)

  const bySize = new Map()
  for (const file of files) {
    if (file.size === 0) continue // 空文件重复没有意义
    if (!bySize.has(file.size)) bySize.set(file.size, [])
    bySize.get(file.size).push(file)
  }

  const groups = []
  let wastedBytes = 0

  for (const bucket of bySize.values()) {
    if (bucket.length < 2) continue
    const byHash = new Map()
    for (const file of bucket) {
      const hash = hashOf(file.path)
      if (!hash) continue
      if (!byHash.has(hash)) byHash.set(hash, [])
      byHash.get(hash).push(file)
    }
    for (const group of byHash.values()) {
      if (group.length < 2) continue
      const size = group[0].size
      wastedBytes += size * (group.length - 1)
      groups.push({
        size,
        hash: hashOf(group[0].path),
        count: group.length,
        wastedBytes: size * (group.length - 1),
        paths: group.map((file) => file.path),
      })
    }
  }

  groups.sort((a, b) => b.wastedBytes - a.wastedBytes)
  return {
    folder,
    groupCount: groups.length,
    wastedBytes,
    groups: groups.slice(0, limit),
  }
}

/** SHA-256（小文件够用；大文件也流式读，避免把整个文件读进内存）。 */
function hashOf(file) {
  try {
    const crypto = require('node:crypto')
    const hash = crypto.createHash('sha256')
    const buffer = Buffer.alloc(1024 * 1024)
    const fd = fs.openSync(file, 'r')
    try {
      let bytes = 0
      for (;;) {
        const read = fs.readSync(fd, buffer, 0, buffer.length, null)
        if (read <= 0) break
        hash.update(buffer.subarray(0, read))
        bytes += read
      }
      return bytes > 0 ? hash.digest('hex') : null
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

/**
 * 整理建议：**只给方案，不动手**。
 *
 * 每条建议都带"依据"（哪几个数字得出的）和"动作"（可以交给哪个动作表 id）。
 * 这跟 Pulse 的助手是同一个原则：先给方案，由你确认。
 */
function suggest(folder, options = {}) {
  const p = profile(folder, options)
  const suggestions = []

  if (p.duplicateGroups > 0) {
    suggestions.push({
      id: 'duplicates',
      severity: 'high',
      title: `有 ${p.duplicateGroups} 组内容相同的文件，约浪费 ${formatBytes(p.wastedBytes)}`,
      evidence: { duplicateGroups: p.duplicateGroups, wastedBytes: p.wastedBytes },
      action: '先让用户确认保留哪一份，再删除其余；不要自己挑。',
      reversible: true,
    })
  }

  const tmpCount = p.byKind.other ?? 0
  if (p.topExtensions[0] && /^\.(tmp|temp|bak|old|log)$/i.test(p.topExtensions[0].ext) && p.topExtensions[0].count > 3) {
    suggestions.push({
      id: 'temporary-files',
      severity: 'medium',
      title: `${p.topExtensions[0].count} 个临时文件（${p.topExtensions[0].ext}），可以清理`,
      evidence: { extension: p.topExtensions[0].ext, count: p.topExtensions[0].count },
      action: '移到回收站前先列出清单让用户过目。',
      reversible: true,
    })
  }

  if (p.maxDepth >= 5) {
    suggestions.push({
      id: 'deep-nesting',
      severity: 'low',
      title: `目录最深 ${p.maxDepth} 层，可能需要归档整理`,
      evidence: { maxDepth: p.maxDepth },
      action: '建议按「素材 / 项目 / 交付」重新分层，先给方案。',
      reversible: true,
    })
  }

  if (p.recentRatio < 0.05 && p.fileCount > 50) {
    suggestions.push({
      id: 'cold-archive',
      severity: 'low',
      title: `${Math.round((1 - p.recentRatio) * 100)}% 的文件 30 天内没动过，像归档目录`,
      evidence: { recentRatio: p.recentRatio, fileCount: p.fileCount },
      action: '可以整体归档到冷存储；先问用户。',
      reversible: true,
    })
  }

  if (p.totalSize > 1024 * 1024 * 1024) {
    suggestions.push({
      id: 'large-folder',
      severity: 'medium',
      title: `整个文件夹 ${formatBytes(p.totalSize)}，按子目录拆分会更好管理`,
      evidence: { totalSize: p.totalSize, dirCount: p.dirCount },
      action: '给出拆分方案（按子目录 / 按类型），让用户选。',
      reversible: true,
    })
  }

  return {
    folder,
    profile: p,
    suggestionCount: suggestions.length,
    suggestions,
    note: '这些只是建议。动手前必须让用户确认；删除类操作要过确认卡。',
  }
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = Number(bytes) || 0
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`
}

module.exports = { profile, duplicates, suggest, walk, kindOf, formatBytes }
