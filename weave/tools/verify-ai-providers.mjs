// AI provider 插件验收。
//
// 关键安全点：这些 provider 会**写别人的配置文件**。所以测试全程把 USERPROFILE
// 指到临时目录，`~` 全部展开到那里 —— 绝不会碰本机真实的 Cursor / Codex / DSH 配置。
//
// 覆盖四件事：
//   1) 7 份内置 manifest 都合法、格式都在支持列表里
//   2) 每种写入格式：写进去 → 认得出"已连接" → 摘干净 → 认得出"未连接"
//   3) 写入不能破坏用户已有的其它配置（merge 语义）
//   4) 坏 manifest 被拒绝，不往磁盘写半成品

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')

// 先把 HOME 指到临时目录，再加载模块 —— expandPath 用的是 os.homedir()。
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-ai-providers-'))
process.env.USERPROFILE = sandbox
process.env.HOME = sandbox

const require = createRequire(import.meta.url)
const providers = require('../electron/ai-providers.cjs')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// ---- 1. 内置 manifest ------------------------------------------------------

const builtin = fs
  .readdirSync(path.join(weaveRoot, 'examples', 'ai-providers'))
  .filter((name) => name.endsWith('.json'))

check('内置 provider 有 7 份', builtin.length === 7, `${builtin.length} 份`)

const required = ['ai-dsh', 'ai-codex', 'ai-workbuddy', 'ai-claude-code', 'ai-cursor', 'ai-qoder', 'ai-opencode']
const loaded = providers.listProviders(sandbox)
const ids = loaded.map((item) => item.id)
check(
  '用户点名的 7 个 provider 都在',
  required.every((id) => ids.includes(id)),
  `缺：${required.filter((id) => !ids.includes(id)).join(',') || '无'}`,
)

check(
  '每份 manifest 都通过校验（没有 invalid）',
  loaded.every((item) => !item.invalid),
  loaded.filter((item) => item.invalid).map((item) => item.id).join(',') || '全部合法',
)

check(
  '所有 provider 的格式都在支持列表里',
  loaded.every((item) => providers.FORMATS.includes(item.format)),
  [...new Set(loaded.map((item) => item.format))].join(', '),
)

// ---- 2. 每种格式的写 / 查 / 摘 ---------------------------------------------

/** 造一个目标文件，写入前先放一条"用户自己的"配置，验证 merge 不破坏它。 */
function exerciseStandard(providerId, preset, assertPreserved) {
  const userData = path.join(sandbox, `ud-${providerId}`)
  fs.mkdirSync(userData, { recursive: true })

  const target = path.join(sandbox, `${providerId}-target.json`)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, JSON.stringify(preset, null, 2), 'utf8')

  // 把 manifest 的 paths 指向这个文件：复制一份改路径，模拟真实布局。
  const manifest = JSON.parse(
    fs.readFileSync(path.join(weaveRoot, 'examples', 'ai-providers', `${providerId}.json`), 'utf8'),
  )
  manifest.ai.paths = [target]
  const installedDir = path.join(userData, 'ai-providers')
  fs.mkdirSync(installedDir, { recursive: true })
  fs.writeFileSync(path.join(installedDir, `${providerId}.json`), JSON.stringify(manifest), 'utf8')

  const before = providers.listProviders(userData).find((item) => item.id === providerId)
  check(`${providerId}：初始未连接`, before?.connected === false)

  const install = providers.installProvider(userData, providerId)
  check(`${providerId}：安装成功`, install.ok === true, install.error ?? '')

  const after = providers.listProviders(userData).find((item) => item.id === providerId)
  check(`${providerId}：安装后认得出已连接`, after?.connected === true)

  const written = readJsonSafe(target)
  check(`${providerId}：写入用了 Weave 自己的可执行文件`, Boolean(written) && assertPreserved(written), JSON.stringify(written)?.slice(0, 120))

  const uninstall = providers.uninstallProvider(userData, providerId)
  check(`${providerId}：卸载成功`, uninstall.ok === true, uninstall.error ?? '')

  const gone = providers.listProviders(userData).find((item) => item.id === providerId)
  check(`${providerId}：卸载后未连接`, gone?.connected === false)

  const restored = readJsonSafe(target)
  check(
    `${providerId}：用户原有配置还在`,
    Boolean(restored) && JSON.stringify(restored).includes('userOwnedEntry'),
    JSON.stringify(restored)?.slice(0, 120),
  )
}

exerciseStandard(
  'ai-cursor',
  { mcpServers: { userOwnedEntry: { command: 'keep-me' } } },
  (written) => Boolean(written?.mcpServers?.weave?.command),
)

exerciseStandard(
  'ai-claude-code',
  { mcpServers: { userOwnedEntry: { command: 'keep-me' } } },
  (written) => Boolean(written?.mcpServers?.weave?.command),
)

exerciseStandard(
  'ai-opencode',
  { mcp: { userOwnedEntry: { type: 'local', command: ['keep-me'] } } },
  (written) => written?.mcp?.weave?.type === 'local' && Array.isArray(written.mcp.weave.command),
)

// ---- 3. TOML（Codex）：追加块 + 精确摘除 -----------------------------------

{
  const userData = path.join(sandbox, 'ud-codex')
  fs.mkdirSync(userData, { recursive: true })
  const target = path.join(sandbox, 'codex', 'config.toml')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, 'model = "gpt-5"\nuser_owned = true\n', 'utf8')

  const manifest = JSON.parse(
    fs.readFileSync(path.join(weaveRoot, 'examples', 'ai-providers', 'ai-codex.json'), 'utf8'),
  )
  manifest.ai.paths = [target]
  const installedDir = path.join(userData, 'ai-providers')
  fs.mkdirSync(installedDir, { recursive: true })
  fs.writeFileSync(path.join(installedDir, 'ai-codex.json'), JSON.stringify(manifest), 'utf8')

  check('ai-codex：初始未连接', providers.listProviders(userData).find((i) => i.id === 'ai-codex')?.connected === false)
  const install = providers.installProvider(userData, 'ai-codex')
  check('ai-codex：安装成功', install.ok === true, install.error ?? '')

  const toml = fs.readFileSync(target, 'utf8')
  check('ai-codex：写入了 [mcp_servers.weave] 段', toml.includes('[mcp_servers.weave]'))
  check('ai-codex：用户原有配置还在', toml.includes('model = "gpt-5"') && toml.includes('user_owned = true'))
  check('ai-codex：安装后认得出已连接', providers.listProviders(userData).find((i) => i.id === 'ai-codex')?.connected === true)

  providers.uninstallProvider(userData, 'ai-codex')
  const after = fs.readFileSync(target, 'utf8')
  check('ai-codex：卸载后没有残留 weave 段', !after.includes('[mcp_servers.weave]'))
  check('ai-codex：卸载后用户配置仍完整', after.includes('model = "gpt-5"') && after.includes('user_owned = true'))
  check('ai-codex：卸载后未连接', providers.listProviders(userData).find((i) => i.id === 'ai-codex')?.connected === false)
}

// ---- 4. 坏 manifest --------------------------------------------------------

{
  const userData = path.join(sandbox, 'ud-bad')
  const dir = path.join(userData, 'ai-providers')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'ai-broken.json'),
    JSON.stringify({ id: 'ai-broken', name: '坏的', ai: { format: 'no-such-format' } }),
    'utf8',
  )
  const list = providers.listProviders(userData)
  const broken = list.find((item) => item.id === 'ai-broken')
  check('坏 manifest 被标成 invalid 而不是崩掉', broken?.invalid === true, (broken?.errors ?? []).join('；'))
  check(
    '坏 manifest 不会出现在可安装列表里',
    providers.installProvider(userData, 'ai-broken').ok === false,
  )
}

// ---- 5. 从插件源安装（本地 http fixture） ----------------------------------

{
  const userData = path.join(sandbox, 'ud-market')
  fs.mkdirSync(userData, { recursive: true })
  const goodManifest = {
    id: 'ai-from-market',
    name: '来自市场的 AI',
    version: '2.0.0',
    ai: { format: 'json-mcpServers', paths: [path.join(sandbox, 'market-target.json')], note: '测试用' },
  }

  const server = http.createServer((request, response) => {
    if (request.url === '/good.json') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(goodManifest))
      return
    }
    if (request.url === '/bad.json') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{ not json')
      return
    }
    response.writeHead(404)
    response.end('nope')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const good = await providers.installFromUrl(userData, `http://127.0.0.1:${port}/good.json`)
  check('插件市场：合法的 provider 能装上', good.ok === true, good.error ?? '')
  check(
    '插件市场：装上的 provider 出现在列表里',
    providers.listProviders(userData).some((item) => item.id === 'ai-from-market'),
  )

  const bad = await providers.installFromUrl(userData, `http://127.0.0.1:${port}/bad.json`)
  check('插件市场：不是 JSON 的插件被拒绝', bad.ok === false, bad.error ?? '')

  const missing = await providers.installFromUrl(userData, `http://127.0.0.1:${port}/none.json`)
  check('插件市场：404 被折成可读错误', missing.ok === false, missing.error ?? '')

  const invalidShape = await providers.installFromUrl(userData, `http://127.0.0.1:${port}/good.json?x=1`)
  check('插件市场：请求失败不抛异常', typeof invalidShape?.ok === 'boolean')

  await new Promise((resolve) => server.close(resolve))
}

// ---- 汇总 ------------------------------------------------------------------

fs.rmSync(sandbox, { recursive: true, force: true })

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} ai-provider checks passed`)
process.exit(failed.length ? 1 : 0)
