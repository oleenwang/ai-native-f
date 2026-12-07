// 把一个扩展目录打成**单文件**发布包：`<id>-<version>.weave-ext.json`。
//
//   node tools/pack-extension.mjs <扩展目录> [--out <目录>] [--json]
//
// 为什么是单文件：扩展要能被一个 raw URL 直接分发（`installFromUrl` 只发一次 GET），
// 而不是要求用户先解压一个 zip。单文件还顺带解决"发布出去的东西和这里的东西是不是
// 同一份"—— 内容哈希覆盖整份 payload，安装侧先校验再落盘。
//
// 包格式与哈希算法在 electron/ai-providers.cjs 里（`EXT_FORMAT` /
// `contentHashOfPayload`）：打包工具和安装侧必须是**同一个**算法，否则打包出来的
// 东西永远装不上。所以这里不重新实现哈希，而是 require 那个模块。
//
// 编码规则：
//   - 能无损按 UTF-8 往返的文件（源码、JSON、Markdown）以 utf8 存，人眼能读；
//   - 其余（图片、二进制）以 base64 存。
//   两种编码都进 sha256 校验，编码本身不影响内容标识。
//
// 退出码：成功 0，失败 1（错误信息是人话，不抛栈）。

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const providers = require(path.join(weaveRoot, 'electron', 'ai-providers.cjs'))

/** 单个文件上限：扩展是"声明",不是数据仓库。超过这个大小宁可拒绝也不悄悄塞进包里。 */
export const MAX_FILE_BYTES = 8 * 1024 * 1024
/** 文件数上限：保持包体积可预期，也避免误把 node_modules 打进去。 */
export const MAX_FILES = 200

/** 打包时跳过的目录 / 文件：它们不是扩展内容，或者本身就是产出物。 */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.cache', 'dist'])
const SKIP_FILE_PATTERN = /\.weave-ext\.json$/i

/** 一份 buffer 是不是能无损按 UTF-8 解释的文本。 */
function utf8TextOrNull(buffer) {
  if (buffer.includes(0)) return null
  const text = buffer.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(buffer)) return null
  return text
}

/** 递归列出目录里的文件（相对路径用 `/`，按字典序排序保证可重复）。 */
function listFiles(root) {
  const files = []
  const walk = (dir, prefix) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      throw new Error(`读不到目录 ${dir}：${error.message}`)
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const absolute = path.join(dir, entry.name)
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(absolute, relative)
        continue
      }
      if (!entry.isFile()) continue
      if (SKIP_FILE_PATTERN.test(entry.name)) continue
      files.push({ absolute, relative })
    }
  }
  walk(root, '')
  files.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))
  return files
}

/**
 * 打包一个扩展目录。
 *
 * @param {string} dir 扩展目录（内含 extension.json）
 * @param {{ out?: string }} [options] out 是输出目录；默认写到扩展目录的上一级
 * @returns {{ ok: boolean, error?: string, errors?: string[], output?: string, pkg?: object, registryEntry?: object }}
 */
export function packExtension(dir, options = {}) {
  const root = path.resolve(String(dir ?? ''))
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { ok: false, error: `不是目录：${dir}` }
  }

  const manifestPath = path.join(root, 'extension.json')
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, error: `缺少 extension.json：${manifestPath}` }
  }
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { ok: false, error: `extension.json 不是合法 JSON：${error.message}` }
  }

  // 校验直接用安装侧那一份规则：打包时不合格的东西，装的时候也一定不合格。
  const errors = providers.validate(manifest)
  if (errors.length) return { ok: false, errors, error: `manifest 不合格：${errors.join('；')}` }
  // id 同时是安装目录名：只允许安全字符（与 ai-providers 的 EXT_ID_PATTERN 一致）。
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(manifest.id))) {
    return { ok: false, error: `id 只能是字母/数字/点/下划线/连字符，且不能以符号开头：「${manifest.id}」` }
  }
  if (!String(manifest.version ?? '').trim()) {
    return { ok: false, error: '缺少 version（发布包文件名要用它，不能为空）' }
  }

  const files = listFiles(root)
  if (files.length > MAX_FILES) {
    return { ok: false, error: `文件太多（${files.length} 个，上限 ${MAX_FILES}）` }
  }
  if (!files.some((file) => file.relative === 'extension.json')) {
    return { ok: false, error: '文件清单里没有 extension.json' }
  }

  const packed = []
  for (const file of files) {
    const safePath = providers.safeExtensionPath(file.relative)
    if (!safePath) return { ok: false, error: `不安全的文件路径：${file.relative}` }
    let data
    try {
      data = fs.readFileSync(file.absolute)
    } catch (error) {
      return { ok: false, error: `读不到文件 ${file.relative}：${error.message}` }
    }
    if (data.length > MAX_FILE_BYTES) {
      return { ok: false, error: `文件太大：${file.relative}（${data.length} 字节，上限 ${MAX_FILE_BYTES}）` }
    }
    const text = utf8TextOrNull(data)
    packed.push({
      path: safePath,
      size: data.length,
      sha256: providers.sha256Hex(data),
      encoding: text === null ? 'base64' : 'utf8',
      content: text === null ? data.toString('base64') : text,
    })
  }

  const payload = { manifest, files: packed }
  const contentHash = providers.contentHashOfPayload(payload)
  const pkg = {
    format: providers.EXT_FORMAT,
    formatVersion: providers.EXT_FORMAT_VERSION,
    id: manifest.id,
    name: manifest.name,
    version: String(manifest.version),
    createdAt: new Date().toISOString(),
    hashAlgorithm: providers.EXT_HASH_ALGORITHM,
    contentHash,
    payload,
  }

  const outDir = path.resolve(options.out ?? path.join(root, '..'))
  const fileName = `${manifest.id}-${pkg.version}.weave-ext.json`
  const output = path.join(outDir, fileName)
  try {
    fs.mkdirSync(outDir, { recursive: true })
    fs.writeFileSync(output, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  } catch (error) {
    return { ok: false, error: `写不出去 ${output}：${error.message}` }
  }

  return {
    ok: true,
    output,
    fileName,
    contentHash,
    fileCount: packed.length,
    size: fs.statSync(output).size,
    pkg,
    registryEntry: {
      id: manifest.id,
      name: manifest.name,
      version: pkg.version,
      description: manifest.description ?? '',
      contentHash,
      fileName,
      bytes: fs.statSync(output).size,
    },
  }
}

function usage() {
  console.log('用法：node tools/pack-extension.mjs <扩展目录> [--out <目录>] [--json]')
  console.log('  例：node tools/pack-extension.mjs examples/extensions/weave-demo')
  console.log('  产出：<out>/<id>-<version>.weave-ext.json（默认 <out> = 扩展目录的上一级）')
}

export function main(argv = process.argv.slice(2)) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    usage()
    return argv.length ? 0 : 1
  }
  const json = argv.includes('--json')
  const positional = []
  let out = undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') continue
    if (arg === '--out') {
      out = argv[index + 1]
      index += 1
      continue
    }
    if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length)
      continue
    }
    positional.push(arg)
  }
  if (!positional.length) {
    usage()
    return 1
  }

  const result = packExtension(positional[0], { out })
  if (!result.ok) {
    console.error(`pack-extension: ${result.error}`)
    return 1
  }

  if (json) {
    console.log(
      JSON.stringify(
        {
          output: result.output,
          contentHash: result.contentHash,
          fileCount: result.fileCount,
          size: result.size,
          registryEntry: result.registryEntry,
        },
        null,
        2,
      ),
    )
    return 0
  }

  console.log(`已打包 ${result.fileCount} 个文件 → ${path.relative(process.cwd(), result.output)}`)
  console.log(`内容 SHA-256：${result.contentHash}`)
  console.log('registry 条目（贴进 ai-registry.json 的 extensions 数组）：')
  console.log(
    JSON.stringify(
      {
        ...result.registryEntry,
        url: `https://example.com/extensions/${result.fileName}`,
      },
      null,
      2,
    ),
  )
  return 0
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (invokedDirectly) {
  process.exitCode = main()
}
