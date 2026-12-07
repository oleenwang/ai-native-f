// P2-1 验收：扩展市场发布链路。
//
// 覆盖 docs/p2-and-journey.md 里 P2-1 的三条验收点：
//   1. 打包 → 从本地 http 装回来 → 装上的扩展与源目录内容一致
//   2. 篡改包内容后安装被拒绝（哈希不符）
//   3. 脚手架生成的扩展能被打包、能被安装
//
// 全部在纯 Node 里跑（不需要 Electron）：发布链路本来就是主进程之外的代码 ——
// tools/pack-extension.mjs、tools/create-extension.mjs、electron/ai-providers.cjs
// 都能脱离桌面壳执行，所以这个套件 regress 里标 ui:false，几十毫秒跑完。
//
// 关键设计：**不碰本机真实配置**。USERPROFILE/HOME 在加载模块之前就指到临时目录，
// `~` 展开不会写到你真正的 Cursor / Codex 配置里。
//
//   node tools/verify-p2-ext.mjs
//
// 退出码即结论：全过 0，有失败 1。

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const nodeExe = process.execPath

// 先隔离 HOME，再加载任何会展开 `~` 的模块。
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-p2-ext-'))
process.env.USERPROFILE = sandbox
process.env.HOME = sandbox

const require = createRequire(import.meta.url)
const providers = require(path.join(weaveRoot, 'electron', 'ai-providers.cjs'))
const { packExtension } = await import('./pack-extension.mjs')
const { createExtension } = await import('./create-extension.mjs')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function freshDir(name) {
  const dir = path.join(sandbox, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 目录里的全部文件（相对路径 → bytes），用来做"装上的 = 源目录"的逐字节比较。 */
function snapshotDir(root) {
  const files = new Map()
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name)
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(absolute, relative)
      else if (entry.isFile()) files.set(relative, fs.readFileSync(absolute))
    }
  }
  walk(root, '')
  return files
}

function sameFiles(left, right) {
  if (left.size !== right.size) return false
  for (const [name, bytes] of left) {
    const other = right.get(name)
    if (!other || !other.equals(bytes)) return false
  }
  return true
}

/** 一个只读的本地 http 源：serve 一个内存里的 JSON 文本。 */
async function startServer(routes) {
  const server = http.createServer((request, response) => {
    const body = routes[request.url]
    if (!body) {
      response.writeHead(404, { 'content-type': 'text/plain' })
      response.end('not found')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }
}

/* --------------------------------------------------------------------------
 * 1. 打包：产出、形状、内容哈希
 * ------------------------------------------------------------------------ */

console.log('\n── 1/5  打包 …────────────────────────────────────────')
const demoDir = path.join(weaveRoot, 'examples', 'extensions', 'weave-demo')
const outDir = freshDir('pack-out')
const packed = packExtension(demoDir, { out: outDir })

check('pack-extension 打包示例扩展成功', packed.ok === true, packed.error ?? '')
const packedFile = packed.output
check(
  '产出文件名是 <id>-<version>.weave-ext.json',
  packed.fileName === 'weave-demo-0.1.0.weave-ext.json' && fs.existsSync(packedFile),
  packed.fileName,
)
const pkg = readJson(packedFile)
check(
  '包声明 format / formatVersion / hashAlgorithm',
  pkg?.format === 'weave-ext' && pkg?.formatVersion === 1 && pkg?.hashAlgorithm === 'sha256',
  `${pkg?.format} v${pkg?.formatVersion} ${pkg?.hashAlgorithm}`,
)
check(
  'contentHash 是 64 位十六进制 SHA-256',
  /^[0-9a-f]{64}$/.test(String(pkg?.contentHash ?? '')),
  String(pkg?.contentHash ?? ''),
)
check(
  '包内 payload 含 extension.json 与 README.md（整目录都在）',
  Array.isArray(pkg?.payload?.files) &&
    pkg.payload.files.some((file) => file.path === 'extension.json') &&
    pkg.payload.files.some((file) => file.path === 'README.md'),
  (pkg?.payload?.files ?? []).map((file) => file.path).join(', '),
)
check(
  '每个文件都带 sha256 / size / encoding',
  (pkg?.payload?.files ?? []).every(
    (file) =>
      /^[0-9a-f]{64}$/.test(String(file.sha256)) &&
      Number.isFinite(file.size) &&
      (file.encoding === 'utf8' || file.encoding === 'base64'),
  ),
)
check(
  '包内 contentHash 与实际 payload 重算结果一致',
  providers.contentHashOfPayload(pkg.payload) === pkg.contentHash,
  `${providers.contentHashOfPayload(pkg.payload).slice(0, 16)}…`,
)
check(
  '打包是确定性的：同一目录再打一次，contentHash 不变',
  packExtension(demoDir, { out: freshDir('pack-out-2') }).contentHash === packed.contentHash,
)

/* --------------------------------------------------------------------------
 * 2. registry 索引示例与实际产物一致
 * ------------------------------------------------------------------------ */

console.log('\n── 2/5  registry 索引 …──────────────────────────────')
const registryPath = path.join(weaveRoot, 'examples', 'ai-registry.json')
const registry = readJson(registryPath)
check(
  'examples/ai-registry.json 存在且是合法索引',
  registry?.format === 'weave-ext-registry' && Array.isArray(registry?.extensions),
  `${registry?.extensions?.length ?? 0} 个条目`,
)
const demoEntry = (registry?.extensions ?? []).find((entry) => entry.id === 'weave-demo')
check('索引里列出了示例扩展并带 contentHash', Boolean(demoEntry?.contentHash), demoEntry?.contentHash ?? '缺失')
check(
  '索引里的 contentHash 与现在打出来的包一致（示例没有过期）',
  demoEntry?.contentHash === packed.contentHash,
  `${String(demoEntry?.contentHash ?? '').slice(0, 16)}… vs ${packed.contentHash.slice(0, 16)}…`,
)
check(
  '索引里的本地路径指向真实存在的包文件',
  Boolean(demoEntry?.local) && fs.existsSync(path.join(weaveRoot, demoEntry.local)),
  demoEntry?.local ?? '',
)
check(
  '索引条目都有 url（粘贴即装所需的那个地址）',
  (registry?.extensions ?? []).every((entry) => /^https?:\/\//.test(String(entry.url ?? ''))),
)

/* --------------------------------------------------------------------------
 * 3. 从本地 http 装回来：内容一致
 * ------------------------------------------------------------------------ */

console.log('\n── 3/5  从本地 http 安装 …───────────────────────────')
const server = await startServer({
  '/weave-demo.weave-ext.json': JSON.stringify(pkg),
  '/legacy.json': JSON.stringify(readJson(path.join(weaveRoot, 'examples', 'ai-providers', 'ai-cursor.json'))),
})
const userData = freshDir('userdata-install')
const installed = await providers.installFromUrl(userData, `${server.url}/weave-demo.weave-ext.json`)
check('从 http 装发布包成功', installed.ok === true, installed.error ?? installed.message ?? '')
check(
  '安装结果带回 providerId / 内容哈希 / 文件数',
  installed.providerId === 'weave-demo' &&
    installed.contentHash === packed.contentHash &&
    installed.files === pkg.payload.files.length,
  `${installed.providerId} ${String(installed.contentHash).slice(0, 12)}… ${installed.files} 个文件`,
)
const extDir = path.join(userData, 'ai-extensions', 'weave-demo')
check('扩展内容解到 <userData>/ai-extensions/weave-demo', fs.existsSync(extDir), extDir)
check(
  '装上的扩展与源目录逐字节一致（整目录）',
  sameFiles(snapshotDir(demoDir), snapshotDir(extDir)),
  `${snapshotDir(demoDir).size} 个文件`,
)
check(
  'manifest 同时落进 ai-providers/，列表逻辑不用改',
  fs.existsSync(path.join(userData, 'ai-providers', 'weave-demo.json')),
)
const listed = providers.listProviders(userData).find((item) => item.id === 'weave-demo')
check(
  '装上的扩展出现在 provider 列表里（source=installed）',
  listed?.source === 'installed' && listed?.name === 'Weave 示例扩展',
  `${listed?.source} / ${listed?.name}`,
)
check(
  'listInstalledExtensions 能列出已装扩展目录',
  providers.listInstalledExtensions(userData).some((item) => item.id === 'weave-demo'),
)

const legacy = await providers.installFromUrl(userData, `${server.url}/legacy.json`)
check(
  '旧的裸 manifest（没有 payload）仍能按原逻辑装上',
  legacy.ok === true && providers.listProviders(userData).some((item) => item.id === 'ai-cursor'),
  legacy.error ?? legacy.message ?? '',
)

/* --------------------------------------------------------------------------
 * 4. 篡改：哈希不符必须拒绝，且不能留下半份扩展
 * ------------------------------------------------------------------------ */

console.log('\n── 4/5  篡改必须被拒绝 …────────────────────────────')
const tamperUser = freshDir('userdata-tamper')

// 4a. 改文件内容，保留 payload 级哈希声明 —— payload 哈希不符。
const tamperedContent = JSON.parse(JSON.stringify(pkg))
const target = tamperedContent.payload.files.find((file) => file.path === 'README.md')
target.content = `${target.content}\n偷偷加的一行\n`
const a = await providers.installFromUrl(tamperUser, `${server.url}/weave-demo.weave-ext.json`)
check('先确认原始包在干净 userData 上装得下（对照组）', a.ok === true, a.error ?? '')

const tamperedServer = await startServer({ '/t.json': JSON.stringify(tamperedContent) })
const b = await providers.installFromUrl(freshDir('userdata-tamper-b'), `${tamperedServer.url}/t.json`)
check(
  '改内容不改哈希 → 拒绝，理由是哈希不符',
  b.ok === false && b.reason === 'hash-mismatch' && /SHA-256/.test(b.error ?? ''),
  `${b.reason}: ${b.error ?? ''}`,
)
const tamperDirB = path.join(sandbox, 'userdata-tamper-b', 'ai-extensions', 'weave-demo')
check('被拒绝的安装没有留下扩展目录（不写半成品）', !fs.existsSync(tamperDirB))

// 4b. 改内容并重算 payload 哈希（但文件级 sha256 没跟着改）—— 仍然要拒绝。
const fileLevel = JSON.parse(JSON.stringify(pkg))
const readmeEntry = fileLevel.payload.files.find((file) => file.path === 'README.md')
readmeEntry.content = `${readmeEntry.content}\n换了一行\n`
// 只重算 payload 级哈希，故意不重算文件的 sha256 / size。
fileLevel.contentHash = providers.contentHashOfPayload(fileLevel.payload)
const fileServer = await startServer({ '/t.json': JSON.stringify(fileLevel) })
const c = await providers.installFromUrl(freshDir('userdata-tamper-c'), `${fileServer.url}/t.json`)
check(
  '重算 payload 哈希但文件摘要不符 → 仍拒绝（文件级二次校验）',
  c.ok === false && c.reason === 'file-hash-mismatch' && /README\.md/.test(c.error ?? ''),
  `${c.reason}: ${c.error ?? ''}`,
)

// 4c. 结构性的坏包：路径越界 / 缺 extension.json / 声明与 manifest 不一致。
const traversal = JSON.parse(JSON.stringify(pkg))
traversal.payload.files[0].path = '../../evil.txt'
traversal.contentHash = providers.contentHashOfPayload(traversal.payload)
const traversalServer = await startServer({ '/t.json': JSON.stringify(traversal) })
const d = await providers.installFromUrl(freshDir('userdata-tamper-d'), `${traversalServer.url}/t.json`)
check('越界路径（../）的包被拒绝', d.ok === false && /不安全|path/.test(d.error ?? ''), d.error ?? '')

const mismatch = JSON.parse(JSON.stringify(pkg))
mismatch.version = '9.9.9'
const mismatchServer = await startServer({ '/t.json': JSON.stringify(mismatch) })
const e = await providers.installFromUrl(freshDir('userdata-tamper-e'), `${mismatchServer.url}/t.json`)
check(
  '包声明与 manifest 的 version 不一致 → 拒绝',
  e.ok === false && /version/.test(e.error ?? ''),
  e.error ?? '',
)

const noManifest = JSON.parse(JSON.stringify(pkg))
noManifest.payload.files = noManifest.payload.files.filter((file) => file.path !== 'extension.json')
noManifest.contentHash = providers.contentHashOfPayload(noManifest.payload)
const noManifestServer = await startServer({ '/t.json': JSON.stringify(noManifest) })
const f = await providers.installFromUrl(freshDir('userdata-tamper-f'), `${noManifestServer.url}/t.json`)
check(
  '缺少 extension.json 的包被拒绝',
  f.ok === false && /extension\.json/.test(f.error ?? ''),
  f.error ?? '',
)

const badHash = JSON.parse(JSON.stringify(pkg))
badHash.contentHash = 'not-a-hash'
const badHashServer = await startServer({ '/t.json': JSON.stringify(badHash) })
const g = await providers.installFromUrl(freshDir('userdata-tamper-g'), `${badHashServer.url}/t.json`)
check('contentHash 形状不合法 → 拒绝', g.ok === false && /contentHash/.test(g.error ?? ''), g.error ?? '')

await tamperedServer.close()
await fileServer.close()
await traversalServer.close()
await mismatchServer.close()
await noManifestServer.close()
await badHashServer.close()

/* --------------------------------------------------------------------------
 * 5. 脚手架：生成 → 打包 → 安装
 * ------------------------------------------------------------------------ */

console.log('\n── 5/5  脚手架 → 打包 → 安装 …──────────────────────')
const scaffoldRoot = freshDir('scaffold-root')
const scaffoldDir = path.join(scaffoldRoot, 'my-provider')
const scaffold = createExtension('my-provider', { dir: scaffoldDir })
check('create-extension 生成目录成功', scaffold.ok === true, scaffold.error ?? '')
check(
  '脚手架产物含 extension.json 与 README.md',
  fs.existsSync(path.join(scaffoldDir, 'extension.json')) && fs.existsSync(path.join(scaffoldDir, 'README.md')),
  (scaffold.files ?? []).join(', '),
)
const scaffoldManifest = readJson(path.join(scaffoldDir, 'extension.json'))
check(
  '脚手架生成的 manifest 通过安装侧校验',
  providers.validate(scaffoldManifest).length === 0 && scaffoldManifest.id === 'my-provider',
  providers.validate(scaffoldManifest).join('；') || '合法',
)
check(
  '脚手架拒绝非法 id',
  createExtension('../evil').ok === false && createExtension('BAD ID').ok === false,
)
check(
  '已有非空目录时脚手架不覆盖（除非 --force）',
  createExtension('my-provider', { dir: scaffoldDir }).ok === false,
)

const scaffoldPacked = packExtension(scaffoldDir, { out: scaffoldRoot })
check('脚手架产物能被 pack-extension 打包', scaffoldPacked.ok === true, scaffoldPacked.error ?? '')
const scaffoldServer = await startServer({
  '/my-provider.weave-ext.json': fs.readFileSync(scaffoldPacked.output, 'utf8'),
})
const scaffoldUser = freshDir('userdata-scaffold')
const scaffoldInstall = await providers.installFromUrl(
  scaffoldUser,
  `${scaffoldServer.url}/my-provider.weave-ext.json`,
)
check('脚手架产物能被安装', scaffoldInstall.ok === true, scaffoldInstall.error ?? '')
check(
  '装上的脚手架扩展与生成目录逐字节一致',
  sameFiles(
    snapshotDir(scaffoldDir),
    snapshotDir(path.join(scaffoldUser, 'ai-extensions', 'my-provider')),
  ),
)
await scaffoldServer.close()

check(
  '卸载会同时清掉扩展目录与 manifest',
  providers.uninstallProvider(scaffoldUser, 'my-provider').ok === true &&
    !fs.existsSync(path.join(scaffoldUser, 'ai-extensions', 'my-provider')) &&
    !fs.existsSync(path.join(scaffoldUser, 'ai-providers', 'my-provider.json')),
)

// CLI 入口也要能跑（不只是函数能调）：子进程各跑一次。
const cliScaffoldDir = path.join(freshDir('cli-root'), 'cli-ext')
try {
  execFileSync(nodeExe, [path.join(here, 'create-extension.mjs'), 'cli-ext', '--dir', cliScaffoldDir], {
    cwd: weaveRoot,
    stdio: 'pipe',
  })
  const cliPack = execFileSync(
    nodeExe,
    [path.join(here, 'pack-extension.mjs'), cliScaffoldDir, '--json'],
    { cwd: weaveRoot, encoding: 'utf8' },
  )
  const cliJson = JSON.parse(cliPack.slice(cliPack.indexOf('{')))
  check(
    '两个工具的 CLI 入口都能直接跑（exit 0 + 产出 JSON）',
    fs.existsSync(cliJson.output) && /^[0-9a-f]{64}$/.test(cliJson.contentHash),
    path.basename(cliJson.output),
  )
} catch (error) {
  check('两个工具的 CLI 入口都能直接跑（exit 0 + 产出 JSON）', false, String(error?.message ?? error))
}

await server.close()
fs.rmSync(sandbox, { recursive: true, force: true })

/* --------------------------------------------------------------------------
 * 汇总
 * ------------------------------------------------------------------------ */

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} p2 extension checks passed`)
process.exit(failed.length ? 1 : 0)
