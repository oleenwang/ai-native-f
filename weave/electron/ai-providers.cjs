// AI provider 插件：装/卸/检测。
//
// 设计要点：**provider 是数据，不是代码。**
//
// 原来我们把"接哪个 AI"写死在 ai-clients.cjs 里 —— 加一个 provider 要改 Weave，
// 而各家工具的配置文件格式随时会变，用户反馈一次就得发一次版本。
//
// 现在每个 provider 是一份 JSON（examples/ai-providers/*.json，也可以从插件源
// 下载）：它自己声明"配置文件在哪、用什么格式、怎么写"。Weave 只实现几种
// **格式写入器**（json-mcpServers / json-opencode / toml-codex / dsh-bundle），
// 认格式不认品牌。某个 provider 变了 → 改它那份 JSON，不动 Weave。
//
// 安装 = 把 manifest 复制进 <userData>/ai-providers/ 并执行一次写入；
// 卸载 = 反向操作，把 Weave 那一条从目标工具里摘掉。

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SERVER_NAME = 'weave'

/** 支持的写入格式。加新格式 = 加一个 writer，不改别处。 */
const FORMATS = ['json-mcpServers', 'json-opencode', 'toml-codex', 'dsh-bundle']

/* ---------------------------------------------------------------------------
 * 发布包（.weave-ext.json）
 *
 * 一个扩展目录能打成**单文件**（便于放在任何静态服务器 / raw URL 上分发）：
 *
 *   {
 *     "format": "weave-ext",
 *     "formatVersion": 1,
 *     "id": "…", "version": "…",
 *     "hashAlgorithm": "sha256",
 *     "contentHash": "<payload 的规范化 JSON 的 SHA-256>",
 *     "payload": { "manifest": {…extension.json…}, "files": [ { path, size, sha256, encoding, content } ] }
 *   }
 *
 * 为什么哈希覆盖的是 `payload` 而不仅仅是文件内容：安装时校验的是"这份包有没有被
 * 改动过"，而包里的文件清单、每个文件的摘要、manifest 都是包的一部分。规范化 JSON
 * （键排序、无空白）保证打包与安装算出同一个值 —— 否则同样的内容会因为键顺序不同
 * 永远校验不过。
 *
 * 诚实边界：这是**完整性**校验，不是签名。能改包的人也能重算哈希；它挡的是传输
 * 损坏与"半路被塞了别的东西"，挡不住发布者本人。要防后者得加签名，需要密钥，
 * 不在这一版里。
 * ------------------------------------------------------------------------- */

const EXT_FORMAT = 'weave-ext'
const EXT_FORMAT_VERSION = 1
const EXT_HASH_ALGORITHM = 'sha256'
/** 已安装扩展目录（相对 userData）。manifest 同时复制进 ai-providers/，列表逻辑不变。 */
const EXT_DIR_NAME = 'ai-extensions'

/** 扩展 id 同时也是目录名：只允许安全字符，不允许路径分隔符。 */
const EXT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

/** 规范化 JSON：键排序、无空白。打包与安装必须得到逐字节相同的结果。 */
function canonicalJson(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

/** 一份包 payload 的内容标识（十六进制 SHA-256）。打包工具与安装侧共用这一个函数。 */
function contentHashOfPayload(payload) {
  return sha256Hex(canonicalJson(payload))
}

/** 扩展文件的相对路径规范化；越界、绝对路径、盘符一律拒绝。 */
function safeExtensionPath(raw) {
  const text = String(raw ?? '').replace(/\\/g, '/')
  if (!text) return null
  if (text.startsWith('/')) return null
  if (/^[A-Za-z]:/.test(text)) return null
  const parts = text.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  return parts.join('/')
}

function extensionsDir(userData) {
  return path.join(userData, EXT_DIR_NAME)
}

/** 包结构校验：返回人话错误列表，空数组表示合格。 */
function validateExtensionPackage(pkg) {
  const errors = []
  if (!pkg || typeof pkg !== 'object') return ['不是对象']
  if (pkg.format !== EXT_FORMAT) errors.push(`format 必须是 ${EXT_FORMAT}`)
  if (pkg.formatVersion !== EXT_FORMAT_VERSION) {
    errors.push(`formatVersion 必须是 ${EXT_FORMAT_VERSION}，当前是 ${JSON.stringify(pkg.formatVersion)}`)
  }
  if (pkg.hashAlgorithm !== undefined && pkg.hashAlgorithm !== EXT_HASH_ALGORITHM) {
    errors.push(`hashAlgorithm 只支持 ${EXT_HASH_ALGORITHM}`)
  }
  if (typeof pkg.contentHash !== 'string' || !/^[0-9a-f]{64}$/i.test(pkg.contentHash.trim())) {
    errors.push('contentHash 必须是 64 位十六进制 SHA-256')
  }

  const payload = pkg.payload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    errors.push('缺少 payload')
    return errors
  }
  for (const key of Object.keys(payload)) {
    if (key !== 'manifest' && key !== 'files') errors.push(`payload 有未知字段「${key}」`)
  }
  if (!Array.isArray(payload.files) || payload.files.length === 0) {
    errors.push('payload.files 必须是非空数组')
  }

  const manifest = payload.manifest
  const manifestErrors = validate(manifest)
  for (const error of manifestErrors) errors.push(`manifest：${error}`)
  if (manifest && typeof manifest === 'object') {
    if (!EXT_ID_PATTERN.test(String(manifest.id ?? ''))) {
      errors.push('manifest.id 只能包含字母/数字/点/下划线/连字符')
    }
    if (pkg.id !== undefined && pkg.id !== manifest.id) errors.push('包声明的 id 与 manifest.id 不一致')
    if (pkg.version !== undefined && manifest.version !== undefined && pkg.version !== manifest.version) {
      errors.push('包声明的 version 与 manifest.version 不一致')
    }
  }

  const seen = new Set()
  if (Array.isArray(payload.files)) {
    for (const [index, entry] of payload.files.entries()) {
      const where = `payload.files[${index}]`
      if (!entry || typeof entry !== 'object') {
        errors.push(`${where} 不是对象`)
        continue
      }
      const safe = safeExtensionPath(entry.path)
      if (!safe) {
        errors.push(`${where} 的 path 不安全（不能是绝对路径或含 ..）`)
        continue
      }
      if (seen.has(safe.toLowerCase())) errors.push(`${where} 的 path 重复：${safe}`)
      seen.add(safe.toLowerCase())
      if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
        errors.push(`${where} 缺少合法的 sha256`)
      }
      if (entry.encoding !== undefined && entry.encoding !== 'utf8' && entry.encoding !== 'base64') {
        errors.push(`${where} 的 encoding 只能是 utf8 / base64`)
      }
      if (typeof entry.content !== 'string') errors.push(`${where} 缺少 content`)
    }
  }
  if (Array.isArray(payload.files) && !seen.has('extension.json')) {
    errors.push('payload.files 必须包含 extension.json')
  }
  return errors
}

/**
 * 安装一个发布包。
 *
 * 顺序上有一个硬要求：**先全部校验、再往磁盘写**。半份扩展比装不上更糟 ——
 * 用户会看到一个"装了但跑不起来"的插件，而失败原因已经丢掉了。
 */
function installExtensionPackage(userData, pkg) {
  const errors = validateExtensionPackage(pkg)
  if (errors.length) {
    return { ok: false, reason: 'invalid-package', error: `插件包不合格：${errors.join('；')}` }
  }

  const payload = pkg.payload
  const manifest = payload.manifest
  const declared = String(pkg.contentHash).toLowerCase()
  const actual = contentHashOfPayload(payload)
  if (declared !== actual) {
    return {
      ok: false,
      reason: 'hash-mismatch',
      declaredHash: declared,
      actualHash: actual,
      error: `包内声明的 SHA-256 与实际内容不符（声明 ${declared.slice(0, 12)}… / 实际 ${actual.slice(0, 12)}…），已拒绝安装`,
    }
  }

  // 文件级摘要：payload 级哈希已经覆盖了 content，这里再挡一次"只改文件不重算"的包，
  // 并且给出到底是哪个文件不对 —— "包坏了"这种话对排查没有帮助。
  const decoded = []
  for (const entry of payload.files) {
    const safePath = safeExtensionPath(entry.path)
    const encoding = entry.encoding === 'base64' ? 'base64' : 'utf8'
    const content = String(entry.content)
    if (encoding === 'base64' && !/^[A-Za-z0-9+/=\s]*$/.test(content)) {
      return { ok: false, reason: 'file-hash-mismatch', error: `扩展文件 ${safePath} 的 base64 内容不合法` }
    }
    const data = Buffer.from(content, encoding)
    const digest = sha256Hex(data)
    if (digest !== String(entry.sha256).toLowerCase()) {
      return {
        ok: false,
        reason: 'file-hash-mismatch',
        file: safePath,
        error: `扩展文件 ${safePath} 的 SHA-256 与包内声明不符，已拒绝安装`,
      }
    }
    if (Number.isFinite(entry.size) && entry.size >= 0 && entry.size !== data.length) {
      return { ok: false, reason: 'file-hash-mismatch', file: safePath, error: `扩展文件 ${safePath} 的大小与包内声明不符` }
    }
    decoded.push({ safePath, data })
  }

  const targetDir = path.join(extensionsDir(userData), manifest.id)
  const stagingDir = `${targetDir}.installing-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.mkdirSync(stagingDir, { recursive: true })
    for (const file of decoded) {
      const absolute = path.join(stagingDir, ...file.safePath.split('/'))
      // 二次确认：join 之后仍然必须落在 staging 目录内（safeExtensionPath 已经挡过，
      // 但落盘路径是最后一道门，不能只信前面那一次判断）。
      const relative = path.relative(stagingDir, absolute)
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`扩展文件路径越界：${file.safePath}`)
      }
      fs.mkdirSync(path.dirname(absolute), { recursive: true })
      fs.writeFileSync(absolute, file.data)
    }
    // 换上去：先删旧目录，再重命名 staging —— 要么是完整的旧版本，要么是完整的新版本。
    fs.rmSync(targetDir, { recursive: true, force: true })
    fs.renameSync(stagingDir, targetDir)
  } catch (error) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true })
    } catch {
      /* 清不掉临时目录不影响结论 */
    }
    return { ok: false, reason: 'install-failed', error: `写入扩展目录失败：${String(error?.message ?? error)}` }
  }

  // manifest 同时落进 ai-providers/：列表、连接、卸载都走原来那套逻辑，不改一遍。
  try {
    const dir = installedDir(userData)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${manifest.id}.json`), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  } catch (error) {
    return {
      ok: false,
      reason: 'install-failed',
      extDir: targetDir,
      error: `扩展已解开但 manifest 写入失败：${String(error?.message ?? error)}`,
    }
  }

  return {
    ok: true,
    providerId: manifest.id,
    name: manifest.name,
    version: manifest.version ?? pkg.version ?? '',
    extDir: targetDir,
    files: decoded.length,
    contentHash: actual,
    message: `已安装 ${manifest.name} 插件（${decoded.length} 个文件，SHA-256 校验通过）`,
  }
}

// ---------------------------------------------------------------------------
// 路径展开
// ---------------------------------------------------------------------------

/** `~` 与 `%VAR%` 展开。各家工具的配置路径都写成人类可读的形式。 */
function expandPath(input) {
  let text = String(input ?? '').trim()
  if (!text) return ''
  if (text.startsWith('~')) text = path.join(os.homedir(), text.slice(1))
  text = text.replace(/%([^%]+)%/g, (whole, name) => process.env[name] ?? whole)
  return path.normalize(text)
}

/** 返回第一个**存在**的候选路径；都不存在时返回第一个（用于新建）。 */
function pickPath(candidates) {
  const expanded = (Array.isArray(candidates) ? candidates : []).map(expandPath).filter(Boolean)
  if (!expanded.length) return null
  const existing = expanded.find((candidate) => fs.existsSync(candidate))
  return { path: existing ?? expanded[0], exists: Boolean(existing) }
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

/** 外部客户端启动 MCP 转发器要用的命令（不依赖系统装 node）。 */
function runnerSpec() {
  return {
    command: process.env.WEAVE_NODE_EXE || process.execPath,
    args: [path.join(__dirname, '..', 'weave-mcp.cjs')],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
}

// ---------------------------------------------------------------------------
// 各格式的"已连接 / 写入 / 移除"
// ---------------------------------------------------------------------------

const writers = {
  /** 标准 mcpServers：Cursor / Claude Code / Qoder / WorkBuddy 都用这个形状。 */
  'json-mcpServers': {
    isConnected(file) {
      return Boolean(readJson(file)?.mcpServers?.[SERVER_NAME])
    },
    write(file) {
      const existing = readJson(file)
      const config = existing && typeof existing === 'object' ? existing : {}
      if (!config.mcpServers || typeof config.mcpServers !== 'object') config.mcpServers = {}
      config.mcpServers[SERVER_NAME] = runnerSpec()
      writeJson(file, config)
      return { ok: true, configPath: file }
    },
    remove(file) {
      const config = readJson(file)
      if (!config?.mcpServers?.[SERVER_NAME]) return { ok: true, configPath: file }
      delete config.mcpServers[SERVER_NAME]
      writeJson(file, config)
      return { ok: true, configPath: file }
    },
  },

  /** opencode：MCP 配置在顶层的 `mcp` 段，形状是 { type, command[], enabled }。 */
  'json-opencode': {
    isConnected(file) {
      return Boolean(readJson(file)?.mcp?.[SERVER_NAME])
    },
    write(file) {
      const existing = readJson(file)
      const config = existing && typeof existing === 'object' ? existing : {}
      if (!config.$schema) config.$schema = 'https://opencode.ai/config.json'
      if (!config.mcp || typeof config.mcp !== 'object') config.mcp = {}
      const spec = runnerSpec()
      config.mcp[SERVER_NAME] = {
        type: 'local',
        command: [spec.command, ...spec.args],
        enabled: true,
        environment: spec.env,
      }
      writeJson(file, config)
      return { ok: true, configPath: file }
    },
    remove(file) {
      const config = readJson(file)
      if (!config?.mcp?.[SERVER_NAME]) return { ok: true, configPath: file }
      delete config.mcp[SERVER_NAME]
      writeJson(file, config)
      return { ok: true, configPath: file }
    },
  },

  /**
   * Codex：config.toml。这里不引 TOML 库，只做**追加块**与**按块删除**：
   * 自己写的那一段有固定首尾注释，能精确摘掉，不碰用户其它配置。
   */
  'toml-codex': {
    marker: '# >>> weave mcp (由 Weave 自动写入，删掉这一段即可断开) >>>',
    endMarker: '# <<< weave mcp <<<',
    isConnected(file) {
      try {
        return fs.readFileSync(file, 'utf8').includes(this.marker)
      } catch {
        return false
      }
    },
    write(file) {
      const spec = runnerSpec()
      const argsToml = spec.args.map((arg) => JSON.stringify(arg)).join(', ')
      const block = [
        this.marker,
        '[mcp_servers.weave]',
        `command = ${JSON.stringify(spec.command)}`,
        `args = [${argsToml}]`,
        'env = { ELECTRON_RUN_AS_NODE = "1" }',
        this.endMarker,
        '',
      ].join('\n')
      let current = ''
      try {
        current = fs.readFileSync(file, 'utf8')
      } catch {
        current = ''
      }
      const stripped = this.removeBlock(current)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, `${stripped.trimEnd()}\n\n${block}`, 'utf8')
      return { ok: true, configPath: file }
    },
    removeBlock(text) {
      const start = text.indexOf(this.marker)
      if (start < 0) return text
      const end = text.indexOf(this.endMarker, start)
      if (end < 0) return text.slice(0, start)
      return text.slice(0, start) + text.slice(end + this.endMarker.length)
    },
    remove(file) {
      let current = ''
      try {
        current = fs.readFileSync(file, 'utf8')
      } catch {
        return { ok: true, configPath: file }
      }
      fs.writeFileSync(file, this.removeBlock(current).trimEnd() + '\n', 'utf8')
      return { ok: true, configPath: file }
    },
  },

  /**
   * DSH：它用 bundle（package.json + cordis.patch.yml + profile 里登记）。
   * 写 bundle 而不是改用户自己的 cordis.patch.yml —— 后者写坏了很难查，
   * bundle 是追加式的，卸载只要从 package.json 去掉两行。
   */
  'dsh-bundle': {
    profileDir() {
      const base = path.join(os.homedir(), '.dsh', 'profiles')
      try {
        const names = fs.readdirSync(base)
        for (const name of names) {
          const dir = path.join(base, name)
          if (fs.existsSync(path.join(dir, 'package.json'))) return dir
        }
      } catch {
        /* 没装 DSH */
      }
      return null
    },
    isConnected() {
      const dir = this.profileDir()
      if (!dir) return false
      const pkg = readJson(path.join(dir, 'package.json'))
      const bundles = pkg?.dsh?.profile?.bundles
      return Array.isArray(bundles) && bundles.includes('@local/weave-dsh-mcp')
    },
    write(_file, bundleRoot) {
      const dir = this.profileDir()
      if (!dir) return { ok: false, error: '没找到 DSH 的 profile（可能没装 DSH）' }
      const profileFile = path.join(dir, 'package.json')
      const profile = readJson(profileFile)
      if (!profile) return { ok: false, error: `读不到 ${profileFile}` }

      const spec = runnerSpec()
      const bundleDir = path.join(bundleRoot, 'weave-dsh-mcp')
      fs.mkdirSync(bundleDir, { recursive: true })
      writeJson(path.join(bundleDir, 'package.json'), {
        name: '@local/weave-dsh-mcp',
        version: '1.0.0',
        private: true,
        type: 'module',
        files: ['cordis.patch.yml'],
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      })
      fs.writeFileSync(
        path.join(bundleDir, 'cordis.patch.yml'),
        [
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
        ].join('\n'),
        'utf8',
      )

      if (!profile.dsh) profile.dsh = {}
      if (!profile.dsh.profile) profile.dsh.profile = {}
      const bundles = Array.isArray(profile.dsh.profile.bundles) ? profile.dsh.profile.bundles : []
      if (!bundles.includes('@local/weave-dsh-mcp')) bundles.push('@local/weave-dsh-mcp')
      profile.dsh.profile.bundles = bundles
      if (!profile.dependencies) profile.dependencies = {}
      profile.dependencies['@local/weave-dsh-mcp'] = `link:${bundleDir.replace(/\\/g, '/')}`

      const backup = path.join(dir, 'package.json.weave-backup')
      if (!fs.existsSync(backup)) fs.copyFileSync(profileFile, backup)
      writeJson(profileFile, profile)
      return { ok: true, configPath: profileFile, bundleDir }
    },
    remove() {
      const dir = this.profileDir()
      if (!dir) return { ok: true }
      const profileFile = path.join(dir, 'package.json')
      const profile = readJson(profileFile)
      if (!profile) return { ok: false, error: `读不到 ${profileFile}` }
      const bundles = profile?.dsh?.profile?.bundles
      if (Array.isArray(bundles)) {
        profile.dsh.profile.bundles = bundles.filter((item) => item !== '@local/weave-dsh-mcp')
      }
      if (profile.dependencies) delete profile.dependencies['@local/weave-dsh-mcp']
      writeJson(profileFile, profile)
      return { ok: true, configPath: profileFile }
    },
  },
}

// ---------------------------------------------------------------------------
// manifest 校验与加载
// ---------------------------------------------------------------------------

function validate(manifest) {
  const errors = []
  if (!manifest || typeof manifest !== 'object') return ['不是对象']
  if (!String(manifest.id ?? '').trim()) errors.push('缺少 id')
  if (!String(manifest.name ?? '').trim()) errors.push('缺少 name')
  const ai = manifest.ai
  if (!ai || typeof ai !== 'object') {
    errors.push('缺少 ai 段')
    return errors
  }
  if (!FORMATS.includes(ai.format)) errors.push(`ai.format 必须是 ${FORMATS.join(' / ')}`)
  if (ai.format !== 'dsh-bundle') {
    if (!Array.isArray(ai.paths) || ai.paths.length === 0) errors.push('ai.paths 必须是非空数组')
  }
  return errors
}

/** 内置目录（随 Weave 发布）。 */
function builtinDir() {
  return path.join(__dirname, '..', 'examples', 'ai-providers')
}

/** 已安装目录（用户点"连接"之后 manifest 落在这里）。 */
function installedDir(userData) {
  return path.join(userData, 'ai-providers')
}

function readManifestsFrom(dir) {
  const out = []
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return out
  }
  for (const name of names) {
    const file = path.join(dir, name)
    const manifest = readJson(file)
    const errors = validate(manifest)
    if (errors.length) {
      out.push({ id: manifest?.id ?? name, invalid: true, errors, file })
      continue
    }
    out.push({ ...manifest, file, source: dir === builtinDir() ? 'builtin' : 'installed' })
  }
  return out
}

/**
 * 列出所有 provider 及状态。
 *
 * `installed` = manifest 已复制进已安装目录；
 * `connected` = 目标工具的配置里真的已经有 weave 那一条。
 * 两者分开：装了但没连上（比如工具还没装）要能看出来。
 */
function listProviders(userData) {
  const merged = new Map()
  for (const item of readManifestsFrom(builtinDir())) merged.set(item.id, item)
  for (const item of readManifestsFrom(installedDir(userData))) merged.set(item.id, item)

  return [...merged.values()].map((manifest) => {
    if (manifest.invalid) return manifest
    const writer = writers[manifest.ai.format]
    let target = null
    let connected = false
    let targetExists = false
    try {
      if (manifest.ai.format === 'dsh-bundle') {
        // DSH 的"目标"是它的 profile 目录，不是某个文件 —— 装了没装要单独问。
        const profileDir = writer.profileDir()
        targetExists = Boolean(profileDir)
        target = profileDir ? { path: profileDir, exists: true } : null
      } else {
        target = pickPath(manifest.ai.paths)
        targetExists = Boolean(target?.exists)
      }
      connected = writer.isConnected(target?.path)
    } catch {
      connected = false
    }
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version ?? '',
      description: manifest.description ?? '',
      format: manifest.ai.format,
      note: manifest.ai.note ?? '',
      restart: manifest.ai.restart ?? '',
      source: manifest.source,
      installed: manifest.source === 'installed',
      targetPath: target?.path ?? null,
      targetExists,
      connected,
    }
  })
}

/** 装上并连上。manifest 复制进已安装目录，然后按格式写一次。 */
function installProvider(userData, id) {
  // 先看已安装目录：用户装过的（可能来自插件源、路径与内置不同）优先。
  const manifests = readManifestsFrom(installedDir(userData)).concat(readManifestsFrom(builtinDir()))
  const manifest = manifests.find((item) => item.id === id && !item.invalid)
  if (!manifest) return { ok: false, error: `没有这个 provider：${id}` }

  const writer = writers[manifest.ai.format]
  if (!writer) return { ok: false, error: `不支持的格式：${manifest.ai.format}` }

  const bundleRoot = path.join(userData, 'ai-providers-bundles')
  let result
  try {
    if (manifest.ai.format === 'dsh-bundle') {
      result = writer.write(null, bundleRoot)
    } else {
      const target = pickPath(manifest.ai.paths)
      if (!target) return { ok: false, error: '这个 provider 没有声明配置路径' }
      result = writer.write(target.path)
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
  if (!result.ok) return result

  // 只有写成功才把 manifest 落进已安装目录：失败却在插件页显示"已安装"是骗人。
  try {
    const dir = installedDir(userData)
    fs.mkdirSync(dir, { recursive: true })
    fs.copyFileSync(manifest.file, path.join(dir, `${manifest.id}.json`))
  } catch {
    /* 复制失败不影响已经写好的配置，插件页会显示为"未安装但已连接" */
  }

  return {
    ok: true,
    providerId: manifest.id,
    configPath: result.configPath ?? null,
    bundleDir: result.bundleDir ?? null,
    message: `${manifest.name} 已接上。${manifest.ai.restart ?? ''}`,
    needsRestart: true,
  }
}

/** 断开并卸载：先从目标工具里摘掉，再删已安装的 manifest。 */
function uninstallProvider(userData, id) {
  const manifests = readManifestsFrom(installedDir(userData)).concat(readManifestsFrom(builtinDir()))
  const manifest = manifests.find((item) => item.id === id && !item.invalid)
  if (!manifest) return { ok: false, error: `没有这个 provider：${id}` }

  const writer = writers[manifest.ai.format]
  let result
  try {
    if (manifest.ai.format === 'dsh-bundle') {
      result = writer.remove()
    } else {
      const target = pickPath(manifest.ai.paths)
      result = target ? writer.remove(target.path) : { ok: true }
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
  if (result && result.ok === false) return result

  try {
    fs.rmSync(path.join(installedDir(userData), `${manifest.id}.json`), { force: true })
  } catch {
    /* 删不掉不影响断开 */
  }
  // 发布包装进来的多文件目录也一并清掉：留着会在「已安装」里显示一个连不上的空壳。
  const extDir = installedExtensionDir(userData, manifest.id)
  if (extDir) {
    try {
      fs.rmSync(extDir, { recursive: true, force: true })
    } catch {
      /* 目录被占用时留给用户手删，不影响断开本身 */
    }
  }
  return { ok: true, providerId: manifest.id, message: `${manifest.name} 已断开。` }
}

/**
 * 从插件源安装一份扩展。
 *
 * 两种可装的东西走同一个入口：
 *   1. 一份裸 manifest（旧格式，`ai-providers/*.json` 的样子）；
 *   2. 一个发布包（`format: "weave-ext"`，由 tools/pack-extension.mjs 产出）——
 *      多文件、带内容 SHA-256，安装前先校验，不符就拒绝，不往磁盘写半成品。
 *
 * URL 指向任何人的仓库都一样：下载 → 校验 → 落到已安装目录。
 */
async function installFromUrl(userData, url) {
  let text
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
    if (!response.ok) return { ok: false, error: `下载失败：HTTP ${response.status}` }
    text = await response.text()
  } catch (error) {
    return { ok: false, error: `下载失败：${String(error?.message ?? error)}` }
  }

  let manifest
  try {
    manifest = JSON.parse(text)
  } catch {
    return { ok: false, error: '下载到的不是合法 JSON' }
  }

  // 发布包：多文件 + 内容哈希。裸 manifest 是它的单文件特例，走下面老逻辑。
  if (manifest && typeof manifest === 'object' && manifest.format === EXT_FORMAT) {
    return installExtensionPackage(userData, manifest)
  }

  const errors = validate(manifest)
  if (errors.length) return { ok: false, error: `插件不合格：${errors.join('；')}` }

  try {
    const dir = installedDir(userData)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, `${manifest.id}.json`),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    )
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
  return { ok: true, providerId: manifest.id, name: manifest.name, message: `已安装 ${manifest.name} 插件` }
}

/** 已安装扩展的目录（发布包装进来的多文件内容）。不存在返回 null。 */
function installedExtensionDir(userData, id) {
  if (!EXT_ID_PATTERN.test(String(id ?? ''))) return null
  const dir = path.join(extensionsDir(userData), String(id))
  return fs.existsSync(dir) ? dir : null
}

/** 列出已安装的扩展目录（发布包装的；裸 manifest 没有目录）。 */
function listInstalledExtensions(userData) {
  const out = []
  let names = []
  try {
    names = fs.readdirSync(extensionsDir(userData), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return out
  }
  for (const name of names) {
    const dir = path.join(extensionsDir(userData), name)
    const manifest = readJson(path.join(dir, 'extension.json'))
    out.push({ id: name, dir, manifest })
  }
  return out
}

module.exports = {
  SERVER_NAME,
  FORMATS,
  EXT_FORMAT,
  EXT_FORMAT_VERSION,
  EXT_HASH_ALGORITHM,
  expandPath,
  validate,
  validateExtensionPackage,
  canonicalJson,
  contentHashOfPayload,
  sha256Hex,
  safeExtensionPath,
  extensionsDir,
  installedExtensionDir,
  listInstalledExtensions,
  listProviders,
  installProvider,
  uninstallProvider,
  installFromUrl,
  runnerSpec,
}
