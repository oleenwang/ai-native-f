// AI 客户端接入。
//
// 设计目标：让用户**不用理解 MCP** 就能连上。
//
// 原来的设置页要求用户在「内嵌任意 AI 界面」和「外部客户端（MCP）」之间做选择，
// 还要自己复制一段 JSON 粘到别处 —— 这套术语对不写代码的人是纯噪音。用户要的
// 只有一件事：让我的 AI 能用上这个文件管理器。
//
// 所以这里做检测 + 自动写配置：
//   - 常见的 mcpServers 型客户端（Claude Desktop / Cursor / Cline / Windsurf）：
//     往它的配置文件里 merge 一条 weave 条目，不动其它内容。
//   - DSH：它用 bundle（package.json + cordis.patch.yml + profile 里登记）。
//     生成一个小 bundle 目录并登记进 profile，重启 DSH 生效。
//
// 所有写入都是**追加式且可撤销**的：不动用户已有配置，disconnect 能干净退回。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SERVER_NAME = 'weave'

/** 标准 mcpServers 型客户端。路径按平台给，Windows 优先。 */
function standardClients() {
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
  const home = os.homedir()
  return [
    {
      id: 'claude',
      name: 'Claude Desktop',
      kind: 'mcp-json',
      configPath: path.join(appData, 'Claude', 'claude_desktop_config.json'),
    },
    {
      id: 'cursor',
      name: 'Cursor',
      kind: 'mcp-json',
      configPath: path.join(home, '.cursor', 'mcp.json'),
    },
    {
      id: 'cline',
      name: 'Cline (VS Code)',
      kind: 'mcp-json',
      configPath: path.join(
        appData,
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json',
      ),
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      kind: 'mcp-json',
      configPath: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    },
  ]
}

/** DSH 的 profile 目录（存在才算装了）。 */
function dshProfileDir() {
  return path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** 这个标准客户端是否已经配好 weave。 */
function standardConnected(client) {
  const config = readJson(client.configPath)
  return Boolean(config?.mcpServers?.[SERVER_NAME])
}

/** DSH profile 里是否已经登记了我们的 bundle。 */
function dshConnected(profileDir) {
  const pkg = readJson(path.join(profileDir, 'package.json'))
  const bundles = pkg?.dsh?.profile?.bundles
  return Array.isArray(bundles) && bundles.includes('@local/weave-dsh-mcp')
}

/**
 * 列出可接入的客户端及状态。
 *
 * `detected` 是"这个客户端装了没"，`connected` 是"Weave 接上了没"。
 * 两者要分开：装是前提，接上是结果，界面要能分别显示。
 */
function detectClients() {
  const list = standardClients().map((client) => ({
    id: client.id,
    name: client.name,
    kind: client.kind,
    configPath: client.configPath,
    detected: fs.existsSync(client.configPath) || fs.existsSync(path.dirname(client.configPath)),
    connected: standardConnected(client),
    canAutoConfigure: true,
  }))

  const profileDir = dshProfileDir()
  list.unshift({
    id: 'dsh',
    name: 'DSH',
    kind: 'dsh-bundle',
    configPath: profileDir,
    detected: fs.existsSync(path.join(profileDir, 'package.json')),
    connected: dshConnected(profileDir),
    canAutoConfigure: true,
  })

  return list
}

/** 外部客户端启动 MCP 转发器要用的命令（不依赖系统装 node）。 */
function runnerSpec() {
  return {
    command: process.env.WEAVE_NODE_EXE || process.execPath,
    args: [path.join(__dirname, '..', 'weave-mcp.cjs')],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
}

/** 标准 mcpServers 客户端：merge 一条，不动别的。 */
function connectStandard(client) {
  const existing = readJson(client.configPath)
  const config = existing && typeof existing === 'object' ? existing : {}
  if (!config.mcpServers || typeof config.mcpServers !== 'object') config.mcpServers = {}
  config.mcpServers[SERVER_NAME] = runnerSpec()
  writeJson(client.configPath, config)
  return {
    ok: true,
    clientId: client.id,
    configPath: client.configPath,
    message: `已写入 ${client.name} 的配置，重启 ${client.name} 后生效。`,
    needsRestart: true,
  }
}

function disconnectStandard(client) {
  const config = readJson(client.configPath)
  if (!config?.mcpServers?.[SERVER_NAME]) {
    return { ok: true, clientId: client.id, message: '本来就没接上。' }
  }
  delete config.mcpServers[SERVER_NAME]
  writeJson(client.configPath, config)
  return {
    ok: true,
    clientId: client.id,
    configPath: client.configPath,
    message: `已从 ${client.name} 移除，重启后生效。`,
    needsRestart: true,
  }
}

/** DSH bundle 的 package.json。 */
function dshBundlePackage() {
  return {
    name: '@local/weave-dsh-mcp',
    version: '1.0.0',
    private: true,
    type: 'module',
    files: ['cordis.patch.yml', 'README.md'],
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
}

/** DSH bundle 的 patch：插入一个 MCP client 指向 weave-mcp.cjs。 */
function dshBundlePatch() {
  const spec = runnerSpec()
  const yamlLines = [
    '- insert:',
    '    - id: weave-dsh-mcp',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    `        serverName: ${SERVER_NAME}`,
    '        transport: stdio',
    `        command: ${JSON.stringify(spec.command)}`,
    '        args:',
    ...spec.args.map((arg) => `          - ${JSON.stringify(arg)}`),
    '        env:',
    ...Object.entries(spec.env).map(([key, value]) => `          ${key}: ${JSON.stringify(value)}`),
    '        failOnStartupError: true',
    '',
  ]
  return yamlLines.join('\n')
}

/**
 * 接上 DSH：写 bundle 目录 + 在 profile 里登记。
 *
 * 为什么不直接改 cordis.patch.yml：那是**用户自己的** patch 层，写坏了用户
 * 很难查。bundle 是追加式的，卸载只要从 package.json 里去掉两行。
 */
function connectDsh(bundleRoot) {
  const profileDir = dshProfileDir()
  const profileFile = path.join(profileDir, 'package.json')
  const profile = readJson(profileFile)
  if (!profile) {
    return { ok: false, error: `读不到 DSH 的 profile：${profileFile}` }
  }

  const bundleDir = path.join(bundleRoot, 'weave-dsh-mcp')
  fs.mkdirSync(bundleDir, { recursive: true })
  writeJson(path.join(bundleDir, 'package.json'), dshBundlePackage())
  fs.writeFileSync(path.join(bundleDir, 'cordis.patch.yml'), dshBundlePatch(), 'utf8')
  fs.writeFileSync(
    path.join(bundleDir, 'README.md'),
    '# Weave 的 DSH 接入包\n\n由 Weave 自动生成，作用是把 weave-mcp.cjs 注册成 DSH 的 MCP 服务器。\n删除本目录并在 DSH profile 的 package.json 里去掉 `@local/weave-dsh-mcp` 即可退回。\n',
    'utf8',
  )

  if (!profile.dsh) profile.dsh = {}
  if (!profile.dsh.profile) profile.dsh.profile = {}
  const bundles = Array.isArray(profile.dsh.profile.bundles) ? profile.dsh.profile.bundles : []
  if (!bundles.includes('@local/weave-dsh-mcp')) bundles.push('@local/weave-dsh-mcp')
  profile.dsh.profile.bundles = bundles

  if (!profile.dependencies) profile.dependencies = {}
  profile.dependencies['@local/weave-dsh-mcp'] = `link:${bundleDir.replace(/\\/g, '/')}`

  // 先备份一份，出问题用户能自己退回去。
  const backup = path.join(profileDir, 'package.json.weave-backup')
  if (!fs.existsSync(backup)) {
    fs.copyFileSync(profileFile, backup)
  }

  writeJson(profileFile, profile)
  return {
    ok: true,
    clientId: 'dsh',
    configPath: profileFile,
    bundleDir,
    backupPath: backup,
    message: '已登记到 DSH，重启 DSH 后生效。如果 DSH 起不来，用「断开」退回。',
    needsRestart: true,
  }
}

function disconnectDsh() {
  const profileDir = dshProfileDir()
  const profileFile = path.join(profileDir, 'package.json')
  const profile = readJson(profileFile)
  if (!profile) return { ok: false, error: `读不到 DSH 的 profile：${profileFile}` }

  const bundles = profile?.dsh?.profile?.bundles
  if (Array.isArray(bundles)) {
    profile.dsh.profile.bundles = bundles.filter((item) => item !== '@local/weave-dsh-mcp')
  }
  if (profile.dependencies) delete profile.dependencies['@local/weave-dsh-mcp']
  writeJson(profileFile, profile)
  return {
    ok: true,
    clientId: 'dsh',
    configPath: profileFile,
    message: '已从 DSH 移除，重启 DSH 后生效。',
    needsRestart: true,
  }
}

/** 接上某个客户端。`bundleRoot` 用来放 DSH bundle。 */
function connectClient(clientId, bundleRoot) {
  if (clientId === 'dsh') return connectDsh(bundleRoot)
  const client = standardClients().find((item) => item.id === clientId)
  if (!client) return { ok: false, error: `不认识的客户端：${clientId}` }
  try {
    return connectStandard(client)
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

function disconnectClient(clientId) {
  if (clientId === 'dsh') {
    try {
      return disconnectDsh()
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }
  const client = standardClients().find((item) => item.id === clientId)
  if (!client) return { ok: false, error: `不认识的客户端：${clientId}` }
  try {
    return disconnectStandard(client)
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

module.exports = {
  SERVER_NAME,
  detectClients,
  connectClient,
  disconnectClient,
  runnerSpec,
}
