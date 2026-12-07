// 扩展脚手架：生成一个**能装**的最小扩展目录。
//
//   node tools/create-extension.mjs <id> [--dir <目录>] [--name <显示名>] [--force]
//
// 默认生成到 examples/extensions/<id>/，内容只有两个文件：
//   extension.json   —— 安装侧唯一必需的东西（id / name / version / ai 段）
//   README.md        —— 给人看的：怎么打包、怎么装、改哪里
//
// "最小可装"是硬要求：脚手架产物必须能直接被 pack-extension 打包、被
// installFromUrl 装上。所以这里生成的 manifest 走的是与安装侧同一套校验
// （electron/ai-providers.cjs 的 validate），不是另写一份形状。
//
// 已有同名目录时默认拒绝覆盖（脚手架不该悄悄改掉别人的文件）；--force 才覆盖。

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const providers = require(path.join(weaveRoot, 'electron', 'ai-providers.cjs'))

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/

function titleCase(id) {
  return id
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** 生成 manifest（安装侧唯一必需的那份文件）。 */
export function buildManifest(id, options = {}) {
  return {
    id,
    name: options.name || `${titleCase(id)} 扩展`,
    version: options.version || '0.1.0',
    description: options.description || `由 Weave 脚手架生成的 ${id} 扩展（MCP 接入声明）`,
    ...(options.author ? { author: options.author } : {}),
    // ai 段决定"装上去之后写哪个工具的哪份配置"。脚手架只装 MCP 服务器这一种最
    // 常见的形态：它不写代码、只声明目标配置文件，所以能装、能卸、可预期。
    ai: {
      format: 'json-mcpServers',
      paths: options.paths || ['~/.cursor/mcp.json'],
      note: '把 Weave 的 MCP 服务器写进这个工具的 mcpServers（脚手架默认指向 Cursor）',
      restart: '重启对应的 AI 工具后生效',
    },
  }
}

function readmeFor(manifest, id) {
  const slug = `${manifest.id}-${manifest.version}.weave-ext.json`
  return `# ${manifest.name}

由 \`node tools/create-extension.mjs ${id}\` 生成的最小 Weave 扩展。

## 这是什么

一份**声明**，不是一段代码：\`extension.json\` 的 \`ai\` 段说明"装到哪里、
按哪种格式写"，Weave 负责真正把它接进对应的 AI 工具。改格式不用改 Weave。

字段：

| 字段 | 作用 |
| --- | --- |
| \`id\` | 扩展标识，同时是安装目录名（只能字母/数字/点/下划线/连字符） |
| \`name\` / \`version\` / \`description\` | 展示与版本判断 |
| \`ai.format\` | 写入格式：json-mcpServers / json-opencode / toml-codex / dsh-bundle |
| \`ai.paths\` | 目标配置文件路径（支持 \`~\` 与 \`%VAR%\`），按顺序取第一个存在的 |
| \`ai.restart\` | 装完要重启什么，给用户看的那句话 |

## 打包

\`\`\`bash
node tools/pack-extension.mjs examples/extensions/${id}
\`\`\`

产出 \`examples/extensions/${slug}\`，内含内容 SHA-256。把它放到任何静态服务器 /
raw URL 上即可分发。

## 安装

Weave → 设置 → AI → 插件市场 → 粘贴包地址。安装侧会先校验：包内声明的
SHA-256 与实际内容不符就拒绝，不会写半份扩展。

## 改什么

- 换目标工具：改 \`extension.json\` 的 \`ai.format\` / \`ai.paths\`。
- 加文件（图标、说明、脚本）：直接放进本目录，重新打包即可 —— 整目录都会进包。
`
}

/**
 * 生成扩展目录。
 *
 * @param {string} id
 * @param {{ dir?: string, force?: boolean, name?: string, paths?: string[] }} [options]
 */
export function createExtension(id, options = {}) {
  const value = String(id ?? '').trim()
  if (!ID_PATTERN.test(value)) {
    return {
      ok: false,
      error: `扩展 id 不合法：「${value || '(空)'}」—— 只能是 2-41 个小写字母/数字/连字符，且以字母或数字开头`,
    }
  }

  const manifest = buildManifest(value, options)
  const validation = providers.validate(manifest)
  if (validation.length) {
    // 走到这里说明模板本身坏了，这是工具的问题，不是用户输入的问题。
    return { ok: false, error: `脚手架模板不合格：${validation.join('；')}` }
  }

  const dir = path.resolve(options.dir ?? path.join(weaveRoot, 'examples', 'extensions', value))
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0 && !options.force) {
    return { ok: false, error: `目录已存在且不为空：${dir}（要覆盖加 --force）`, dir }
  }

  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'extension.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    fs.writeFileSync(path.join(dir, 'README.md'), readmeFor(manifest, value), 'utf8')
  } catch (error) {
    return { ok: false, error: `写不进去 ${dir}：${error.message}`, dir }
  }

  return { ok: true, dir, manifest, files: ['extension.json', 'README.md'] }
}

function usage() {
  console.log('用法：node tools/create-extension.mjs <id> [--dir <目录>] [--name <显示名>] [--force]')
  console.log('  例：node tools/create-extension.mjs my-provider')
  console.log('  默认生成到 examples/extensions/<id>/（extension.json + README.md）')
}

export function main(argv = process.argv.slice(2)) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    usage()
    return argv.length ? 0 : 1
  }
  const positional = []
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--force') {
      options.force = true
      continue
    }
    if (arg === '--dir' || arg === '--name') {
      const value = argv[index + 1]
      if (!value) {
        console.error(`create-extension: ${arg} 后面缺少值`)
        return 1
      }
      if (arg === '--dir') options.dir = value
      else options.name = value
      index += 1
      continue
    }
    if (arg.startsWith('--dir=')) {
      options.dir = arg.slice('--dir='.length)
      continue
    }
    if (arg.startsWith('--name=')) {
      options.name = arg.slice('--name='.length)
      continue
    }
    positional.push(arg)
  }
  if (positional.length !== 1) {
    usage()
    return 1
  }

  const result = createExtension(positional[0], options)
  if (!result.ok) {
    console.error(`create-extension: ${result.error}`)
    return 1
  }
  console.log(`已生成扩展目录：${path.relative(process.cwd(), result.dir)}`)
  console.log(`  ${result.files.join('\n  ')}`)
  console.log('下一步：')
  console.log(`  node tools/pack-extension.mjs ${path.relative(process.cwd(), result.dir)}`)
  return 0
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (invokedDirectly) {
  process.exitCode = main()
}
