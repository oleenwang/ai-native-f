// Plugin host.
//
// A Weave plugin is a folder with a `plugin.json` that contributes one or more
// of:
//
//   mcp    a stdio MCP server whose tools are re-exported through Weave's own
//          MCP surface, so any connected AI client can call them
//   panel  a page shown inside Weave in its own webview (legacy: a separate
//          document, so it cannot inherit the host's theme tokens)
//   ui     a declaration of which *built-in* Slot component the plugin enables
//          (the v2 way to contribute UI; rendered inside the host's React tree)
//
// Why MCP and not a native library: a plugin that speaks MCP cannot crash the
// app, cannot read arbitrary memory, and works the same whether the AI driving
// Weave is DSH, Claude, Qoder or anything else. The trust boundary is a process,
// not a promise.
//
// Manifest:
//   {
//     "id": "csv-tools",
//     "name": "CSV 工具",
//     "version": "1.0.0",
//     "description": "...",
//     "enabled": true,
//     "mcp": { "command": "node", "args": ["server.cjs"], "env": {} },
//     "panel": { "title": "CSV 工具", "url": "panel.html" },
//     "ui": { "slots": [{ "name": "sidebar.bottom", "entry": "slots/notes.js" }] }
//   }
//
// `ui.slots[].entry` names a component that ships with the host (see
// src/core/slot-providers.ts). Version 1 deliberately does not load external
// JavaScript: the document CSP is strict and running third-party code inside the
// host window needs a sandbox we do not have yet. The manifest can therefore
// only turn a built-in contribution on or off — it never injects code.

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,40}$/
/** A slot name is dotted lowercase: sidebar.bottom, pane.toolbar.actions. */
const SLOT_NAME_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/

/** Live MCP clients, keyed by plugin id. */
const clients = new Map()
let pluginsRoot = null

function setRoot(dir) {
  pluginsRoot = dir
}

function root() {
  return pluginsRoot
}

/**
 * An entry is a relative path inside the plugin directory. Absolute paths and
 * `..` segments are refused: even though v1 never loads the file, a manifest
 * that points outside its own folder is a bug worth reporting at discovery
 * time, not at render time.
 */
function isSafeEntry(entry) {
  if (!entry || typeof entry !== 'string') return false
  if (entry.includes('\0')) return false
  const normalized = entry.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false
  const parts = normalized.split('/')
  return parts.every((part) => part !== '' && part !== '..')
}

/** The `ui` block as the renderer needs it, or null when there is none. */
function normalizeUi(manifest) {
  const ui = manifest && manifest.ui
  if (!ui || typeof ui !== 'object' || Array.isArray(ui)) return null
  const slots = Array.isArray(ui.slots) ? ui.slots : []
  return {
    slots: slots.map((slot) => ({
      name: String((slot && slot.name) ?? ''),
      entry: String((slot && slot.entry) ?? '').replace(/\\/g, '/'),
    })),
  }
}

/** Validate a manifest, returning a list of problems. */
function validate(manifest, dirName) {
  const errors = []
  if (!manifest || typeof manifest !== 'object') return ['清单必须是对象']

  const id = String(manifest.id ?? '')
  if (!ID_RE.test(id)) errors.push('id 必须是小写字母数字加 . _ -，长度 2-41')
  if (dirName && id !== dirName) errors.push(`id 必须与目录名一致（目录是 ${dirName}）`)
  if (!String(manifest.name ?? '').trim()) errors.push('缺少 name')
  if (!String(manifest.version ?? '').trim()) errors.push('缺少 version')

  const hasMcp = Boolean(manifest.mcp && typeof manifest.mcp === 'object')
  const hasPanel = Boolean(manifest.panel && typeof manifest.panel === 'object')
  const hasUi = Boolean(manifest.ui && typeof manifest.ui === 'object')
  if (!hasMcp && !hasPanel && !hasUi) errors.push('至少要提供 mcp、panel 或 ui 之一')

  if (hasMcp) {
    if (!String(manifest.mcp.command ?? '').trim()) errors.push('mcp.command 不能为空')
    if (manifest.mcp.args !== undefined && !Array.isArray(manifest.mcp.args)) {
      errors.push('mcp.args 必须是数组')
    }
  }
  if (hasPanel) {
    if (!String(manifest.panel.title ?? '').trim()) errors.push('panel.title 不能为空')
    if (!String(manifest.panel.url ?? '').trim()) errors.push('panel.url 不能为空')
  }
  if (manifest.ui !== undefined && !hasUi) errors.push('ui 必须是对象')
  if (hasUi) {
    const slots = manifest.ui.slots
    if (!Array.isArray(slots) || slots.length === 0) {
      errors.push('ui.slots 必须是非空数组')
    } else {
      slots.forEach((slot, index) => {
        const name = String((slot && slot.name) ?? '')
        const entry = String((slot && slot.entry) ?? '')
        if (!SLOT_NAME_RE.test(name)) {
          errors.push(`ui.slots[${index}].name 必须是点分的 slot 名（如 sidebar.bottom）`)
        }
        if (!isSafeEntry(entry)) {
          errors.push(`ui.slots[${index}].entry 必须是插件目录内的相对路径`)
        }
      })
    }
  }
  return errors
}

/** Discover plugins on disk. Never throws: a broken plugin is reported, not fatal. */
function discover() {
  const base = root()
  if (!base || !fs.existsSync(base)) return []

  const found = []
  for (const dirName of fs.readdirSync(base)) {
    const dir = path.join(base, dirName)
    let stat
    try {
      stat = fs.statSync(dir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue

    const manifestPath = path.join(dir, 'plugin.json')
    if (!fs.existsSync(manifestPath)) continue

    let manifest
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      found.push({ id: dirName, dir, valid: false, errors: [`清单不是合法 JSON：${error.message}`] })
      continue
    }

    const errors = validate(manifest, dirName)
    found.push({
      id: dirName,
      dir,
      manifest,
      valid: errors.length === 0,
      errors,
      enabled: manifest.enabled !== false,
      hasMcp: Boolean(manifest.mcp),
      hasPanel: Boolean(manifest.panel),
      hasUi: Boolean(manifest.ui),
      // Already normalised so the renderer can consume it directly; the IPC
      // layer forwards this field as `ui` when it exposes the plugin list.
      ui: normalizeUi(manifest),
    })
  }
  return found
}

/* --------------------------------------------------------------------------
 * Minimal MCP stdio client (one per plugin)
 * ------------------------------------------------------------------------ */

function startClient(plugin) {
  const { command, args = [], env = {} } = plugin.manifest.mcp

  // A plugin may ask for `node`; this machine has no Node on PATH, but Electron
  // itself is a Node runtime. Substituting it means plugins need no separate
  // Node install — and it is the same runtime Weave ships.
  const resolvedCommand =
    command === 'node' || command === 'node.exe' ? process.execPath : command
  const childEnv = { ...process.env, ...env }
  if (resolvedCommand === process.execPath) childEnv.ELECTRON_RUN_AS_NODE = '1'

  const child = spawn(resolvedCommand, args, {
    cwd: plugin.dir,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const pending = new Map()
  let nextId = 1
  let buffer = ''
  let tools = []
  let ready = false
  let lastError = null

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (data) => {
    const text = data.toString()
    if (/error/i.test(text)) lastError = text.slice(0, 200)
  })
  child.on('error', (error) => {
    lastError = error.message
  })

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (error) {
        pending.delete(id)
        reject(error)
        return
      }
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`插件没有响应：${method}`))
        }
      }, 10000)
    })

  const notify = (method, params) => {
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    } catch {
      /* child already gone */
    }
  }

  return {
    child,
    request,
    notify,
    get tools() {
      return tools
    },
    set tools(value) {
      tools = value
    },
    get ready() {
      return ready
    },
    set ready(value) {
      ready = value
    },
    get lastError() {
      return lastError
    },
    stop: () => {
      try {
        child.stdin.end()
      } catch {
        /* ignore */
      }
      child.kill()
    },
  }
}

/**
 * Start every enabled MCP plugin and collect its tools.
 *
 * Tool names are namespaced `weave_plugin_<id>_<tool>` so a plugin can never
 * shadow a built-in tool.
 */
async function startAll() {
  stopAll()

  const plugins = discover()
  const report = []

  for (const plugin of plugins) {
    if (!plugin.valid || !plugin.enabled || !plugin.hasMcp) {
      report.push({ id: plugin.id, started: false, reason: plugin.valid ? 'disabled or no mcp (ui/panel only)' : 'invalid' })
      continue
    }

    const client = startClient(plugin)
    try {
      const init = await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'weave-plugin-host', version: '0.1.0' },
      })
      client.notify('notifications/initialized', {})
      const list = await client.request('tools/list', {})
      client.tools = (list.tools ?? []).map((tool) => ({
        ...tool,
        // Keep the plugin's own name: the exported name is sanitised (a plugin id
        // may contain '-' or '.'), so stripping the namespace cannot recover it.
        originalName: tool.name,
        name: `weave_plugin_${plugin.id}_${tool.name}`.replace(/[^a-zA-Z0-9_]/g, '_'),
        description: `[${plugin.manifest.name}] ${tool.description ?? ''}`.trim(),
      }))
      client.ready = true
      clients.set(plugin.id, client)
      report.push({ id: plugin.id, started: true, tools: client.tools.map((t) => t.name), protocol: init.protocolVersion })
    } catch (error) {
      client.stop()
      report.push({ id: plugin.id, started: false, reason: error.message })
    }
  }

  return report
}

function stopAll() {
  for (const client of clients.values()) client.stop()
  clients.clear()
}

/** All plugin-contributed tools, flattened. */
function pluginTools() {
  const tools = []
  for (const client of clients.values()) tools.push(...client.tools)
  return tools
}

/** Find the client that owns a namespaced tool name. */
function ownerOf(toolName) {
  for (const [id, client] of clients) {
    const match = client.tools.find((tool) => tool.name === toolName)
    if (match) return { id, client, original: match.originalName ?? match.name }
  }
  return null
}

/** Proxy one tool call to the owning plugin. */
async function callPluginTool(toolName, args) {
  const owner = ownerOf(toolName)
  if (!owner) return { ok: false, error: `未知的插件工具：${toolName}` }
  try {
    const result = await owner.client.request('tools/call', { name: owner.original, arguments: args ?? {} })
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/**
 * Every `ui` declaration of every enabled, valid plugin, flattened.
 *
 * The renderer uses the same declarations to decide which built-in Slot
 * components to mount; keeping the flattening here means one place validates
 * them and one place reports them. Disabled plugins contribute nothing, which
 * is what makes "停用插件" mean something for the UI as well as for tools.
 */
function uiContributions() {
  const contributions = []
  for (const plugin of discover()) {
    if (!plugin.valid || !plugin.enabled || !plugin.ui) continue
    for (const slot of plugin.ui.slots) {
      contributions.push({ pluginId: plugin.id, name: slot.name, entry: slot.entry })
    }
  }
  return contributions
}

/** Enable or disable a plugin by rewriting its manifest, then restart. */
async function setEnabled(id, enabled) {
  const plugin = discover().find((entry) => entry.id === id)
  if (!plugin || !plugin.valid) return { ok: false, error: '插件不存在或不合法' }

  const manifestPath = path.join(plugin.dir, 'plugin.json')
  const manifest = { ...plugin.manifest, enabled: Boolean(enabled) }
  try {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  } catch (error) {
    return { ok: false, error: error.message }
  }
  await startAll()
  return { ok: true }
}

module.exports = {
  setRoot,
  root,
  discover,
  validate,
  startAll,
  stopAll,
  pluginTools,
  uiContributions,
  callPluginTool,
  setEnabled,
  ID_RE,
  SLOT_NAME_RE,
}
