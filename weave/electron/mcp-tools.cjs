// Tool catalogue and dispatcher for the Weave MCP server.
//
// This is the vendor-neutral surface: any MCP client (Claude Desktop, Qoder,
// Cursor, WorkBuddy, DSH, a homegrown agent) sees exactly these tools. Nothing
// here references a specific assistant product — that is the point.
//
// Each tool maps onto machinery that already exists in the app:
//   file tools    -> fs-service (allowlisted)
//   browser tools -> browser-driver (the same page the user is looking at)
//   context/action-> state the renderer publishes, and the shared action table

const fsService = require('./fs-service.cjs')
const browserDriver = require('./browser-driver.cjs')
const pluginHost = require('./plugin-host.cjs')

/** Set by main.cjs from the renderer's published state. */
let contextProvider = () => ({})
/** Set by main.cjs; runs an action id through the shared action table. */
let actionRunner = null
/** Set by main.cjs; receives one record per tool call for the activity view. */
let activitySink = null
/** Set by main.cjs; asks the renderer to open a directory and select a file. */
let revealHandler = null

function bind({ getContext, runAction, onActivity, reveal }) {
  if (typeof getContext === 'function') contextProvider = getContext
  if (typeof runAction === 'function') actionRunner = runAction
  if (typeof onActivity === 'function') activitySink = onActivity
  if (typeof reveal === 'function') revealHandler = reveal
}

async function revealInRenderer(target, select) {
  if (!revealHandler) return null
  return revealHandler(target, select)
}

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function failure(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

const TOOLS = [
  {
    name: 'weave_get_context',
    description: '当前 Weave 界面状态：标签页、各窗格位置与类型、活动窗格、选中项、打开的网页。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'weave_list_dir',
    description: '列出一个目录的直接子项。路径必须落在 Weave 允许浏览的根目录内。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: '绝对路径' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_read_file',
    description: '读取一个 UTF-8 文本文件的内容（有大小上限）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '绝对路径' },
        limit: { type: 'number', description: '最多返回字节数，默认 200000' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_browser_open',
    description: '在 Weave 的网站窗格里打开一个网址（可指定窗格；不指定则用活动窗格）。受域名策略约束。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) 地址' },
        paneId: { type: 'string', description: '可选，目标窗格 id' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_browser_snapshot',
    description:
      '读取当前网页的语义快照：标题、正文摘要与带序号的可见可交互元素。比原始 DOM 小两个数量级。',
    inputSchema: {
      type: 'object',
      properties: { paneId: { type: 'string', description: '可选，窗格 id' } },
      additionalProperties: false,
    },
  },
  {
    name: 'weave_browser_extract',
    description: '按 CSS 选择器从当前网页抽取重复元素为结构化记录。',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '每条记录的根选择器' },
        fields: {
          type: 'object',
          description: '字段名 -> { selector?, attr? }',
          additionalProperties: true,
        },
        limit: { type: 'number' },
        paneId: { type: 'string' },
      },
      required: ['root', 'fields'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_browser_table',
    description: '把当前网页上的表格抽成表头与行。不指定选择器时挑行数最多的表。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '可选，表格选择器' },
        paneId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'weave_browser_save',
    description: '把当前网页（html 或 text）保存成工作区文件，落在 <Documents>/Weave/data/<host>/ 下。',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['html', 'text'], description: '默认 text' },
        name: { type: 'string', description: '文件名前缀' },
        paneId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'weave_run_action',
    description:
      '按 id 执行 Weave 动作表里的动作。AI 与用户点击走同一张表，因此能力完全一致。高风险动作需要用户确认。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '动作 id，例如 pane.split' },
        args: { type: 'object', description: '动作参数', additionalProperties: true },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_reveal',
    description: '在 Weave 里定位一个文件：打开它所在的目录并选中它。用于把 AI 产出的结果交还给用户。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件或目录的绝对路径' },
        select: { type: 'boolean', description: '是否同时选中，默认 true' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_policy',
    description: '读取 Weave 当前的权限与域名策略，让调用方知道哪些操作被允许。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'weave_rules_list',
    description: '列出已保存的抓取规则。规则是用户可见的 JSON 文件，可读、可改、可 diff。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'weave_rules_save',
    description:
      '保存一条抓取规则。规则文件化是关键：站点改版时改 JSON 而不是改代码，AI 能读能改，用户能 diff。',
    inputSchema: {
      type: 'object',
      properties: {
        rule: {
          type: 'object',
          description:
            '{ id, name, url, extract: {kind:"table"} | {kind:"records", root, fields}, output: {format:"csv"|"jsonl", name} }',
          additionalProperties: true,
        },
      },
      required: ['rule'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_rules_run',
    description: '执行一条抓取规则：导航 → 抽取 → 序列化 → 落盘 → 写审计日志。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '规则 id' },
        paneId: { type: 'string', description: '可选，指定网站窗格' },
        settleMs: { type: 'number', description: '导航后等待毫秒数，默认 1500' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_fill_form',
    description: '批量填写当前网页的表单字段。用快照里的序号或 CSS 选择器定位。不会提交。',
    inputSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          description: '[{ selector? | index?, value }]',
          items: { type: 'object', additionalProperties: true },
        },
        paneId: { type: 'string' },
      },
      required: ['fields'],
      additionalProperties: false,
    },
  },
  {
    name: 'weave_submit_form',
    description:
      '提交当前网页的表单。属于高风险动作，会在 Weave 里弹出确认卡，由用户决定；AI 无法绕过。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '可选，提交控件选择器' },
        index: { type: 'number', description: '可选，快照序号' },
        paneId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'weave_audit_recent',
    description: '读取最近的审计记录：谁在何时对哪个目标做了什么、结果如何。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '默认 20' } },
      additionalProperties: false,
    },
  },
]

/** Pick the pane a browser tool should act on. */
function resolvePane(args) {
  if (args && typeof args.paneId === 'string' && args.paneId) return args.paneId
  const panes = browserDriver.listPanes()
  if (panes.length) return panes[0]
  return null
}

async function dispatchInner(name, args) {
  const input = args ?? {}

  // The forwarder asks for the catalogue so there is one definition of the
  // tool surface, owned by the app.
  if (name === '__list_tools__') {
    // Plugin tools are merged in here: a plugin can add capability without the
    // client knowing a plugin exists.
    return { tools: [...TOOLS, ...pluginHost.pluginTools()] }
  }

  // Anything namespaced to a plugin is proxied to that plugin's process.
  if (name.startsWith('weave_plugin_')) {
    const result = await pluginHost.callPluginTool(name, input)
    if (!result.ok) return failure(result.error ?? '插件调用失败')
    return result.result
  }

  switch (name) {
    case 'weave_get_context':
      // The provider may be async (it reaches into the renderer); await it so
      // the model receives the value rather than a serialized Promise.
      return text(await contextProvider())

    case 'weave_list_dir': {
      const result = await fsService.listDirectory(String(input.path ?? ''))
      if (!result.ok) return failure(result.error ?? '无法读取目录')
      return text({
        path: result.path,
        count: result.entries.length,
        entries: result.entries.slice(0, 500),
      })
    }

    case 'weave_read_file': {
      const result = await fsService.readText(String(input.path ?? ''), Number(input.limit ?? 200_000))
      if (!result.ok) return failure(result.error ?? '无法读取文件')
      return text(result.text ?? '')
    }

    case 'weave_browser_open': {
      const paneId = resolvePane(input)
      if (!paneId) return failure('没有可用的网站窗格，请先在 Weave 里打开一个网页窗格')
      const result = await browserDriver.navigate(paneId, String(input.url ?? ''))
      if (!result.ok) return failure(result.error ?? '导航失败')
      return text({ ok: true, paneId, url: result.url })
    }

    case 'weave_browser_snapshot': {
      const paneId = resolvePane(input)
      if (!paneId) return failure('没有可用的网站窗格')
      const result = await browserDriver.snapshot(paneId)
      if (!result.ok) return failure(result.error ?? '无法读取页面')
      return text(result.snapshot)
    }

    case 'weave_browser_extract': {
      const paneId = resolvePane(input)
      if (!paneId) return failure('没有可用的网站窗格')
      const result = await browserDriver.extract(paneId, {
        root: input.root,
        fields: input.fields,
        limit: input.limit,
      })
      if (!result.ok) return failure(result.error ?? '抽取失败')
      return text({ count: result.count, rows: result.rows })
    }

    case 'weave_browser_table': {
      const paneId = resolvePane(input)
      if (!paneId) return failure('没有可用的网站窗格')
      const result = await browserDriver.table(paneId, input.selector)
      if (!result.ok) return failure(result.error ?? '表格抽取失败')
      return text({ headers: result.headers, rows: result.rows, rowCount: result.rowCount })
    }

    case 'weave_browser_save': {
      const paneId = resolvePane(input)
      if (!paneId) return failure('没有可用的网站窗格')
      const format = input.format === 'html' ? 'html' : 'text'
      const captured = await browserDriver.capture(paneId, format)
      if (!captured.ok) return failure(captured.error ?? '无法读取页面内容')
      const state = browserDriver.state(paneId)
      const saved = await fsService.saveCapture({
        url: state.url,
        name: input.name ?? (state.title || 'capture'),
        format: format === 'html' ? 'html' : 'txt',
        content: captured.content ?? '',
      })
      if (!saved.ok) return failure(saved.error ?? '保存失败')
      return text({ ok: true, path: saved.path, bytes: saved.bytes })
    }

    case 'weave_rules_list': {
      const pipeline = require('./capture-pipeline.cjs')
      return text({ rulesDir: pipeline.rulesDir(), rules: pipeline.listRules() })
    }

    case 'weave_rules_save': {
      const pipeline = require('./capture-pipeline.cjs')
      const result = pipeline.saveRule(input.rule ?? {})
      if (!result.ok) return failure(`规则不合法：${(result.errors ?? []).join('；')}`)
      require('./audit-log.cjs').append({
        action: 'rules.save',
        target: result.path,
        outcome: 'ok',
        meta: { ruleId: result.rule.id },
      })
      return text({ ok: true, path: result.path, rule: result.rule })
    }

    case 'weave_rules_run': {
      const pipeline = require('./capture-pipeline.cjs')
      const rule = pipeline.readRule(String(input.id ?? ''))

      // A rule run must not depend on the user having a web pane open already:
      // open one through the action table, so the pane is created exactly the
      // way a user click would create it.
      if (rule && browserDriver.listPanes().length === 0 && actionRunner) {
        await actionRunner('web.open', { url: rule.url })
        await new Promise((resolve) => setTimeout(resolve, 1800))
      }

      const result = await pipeline.runRule(String(input.id ?? ''), {
        paneId: input.paneId,
        settleMs: input.settleMs,
      })
      if (!result.ok) return failure(result.error ?? '执行失败')
      return text(result)
    }

    case 'weave_fill_form': {
      const paneId = resolvePane(input)
      if (!paneId) return failure('没有可用的网站窗格')
      const result = await browserDriver.fillForm(paneId, input.fields)
      if (!result.ok) return failure(result.error ?? '填写失败')
      require('./audit-log.cjs').append({
        action: 'form.fill',
        target: browserDriver.state(paneId).url,
        outcome: 'ok',
        detail: `${result.filled}/${result.total} 字段`,
      })
      return text({ ok: true, filled: result.filled, total: result.total })
    }

    case 'weave_submit_form': {
      const paneId = resolvePane(input)
      if (!paneId) return failure('没有可用的网站窗格')
      // Submission goes through the action table so Weave's own confirmation
      // gate applies. An assistant cannot submit a form on its own authority.
      if (!actionRunner) return failure('动作表尚未就绪')
      const result = await actionRunner('web.submit', {
        selector: input.selector,
        index: input.index,
      })
      if (!result || result.ok === false) {
        require('./audit-log.cjs').append({
          action: 'form.submit',
          target: browserDriver.state(paneId).url,
          outcome: 'denied',
          detail: result?.message ?? 'user denied',
        })
        return failure(result?.message ?? '提交被拒绝')
      }
      require('./audit-log.cjs').append({
        action: 'form.submit',
        target: browserDriver.state(paneId).url,
        outcome: 'ok',
      })
      return text({ ok: true, message: '已提交' })
    }

    case 'weave_audit_recent': {
      const audit = require('./audit-log.cjs')
      return text({ auditDir: audit.auditDir(), entries: audit.recent(Number(input.limit ?? 20)) })
    }

    case 'weave_reveal': {
      const target = String(input.path ?? '')
      if (!target) return failure('需要文件路径')
      const revealed = await revealInRenderer(target, input.select !== false)
      if (!revealed || revealed.ok === false) {
        return failure(revealed?.message ?? '界面尚未就绪，无法定位文件')
      }
      return text({ ok: true, path: target, directory: revealed.directory ?? null })
    }

    case 'weave_policy': {
      const policy = require('./domain-policy.cjs').snapshot()
      return text({
        // What the caller may do without asking the user. Anything else either
        // opens Weave's own confirmation card or is refused outright.
        readOnlyTools: [
          'weave_get_context',
          'weave_list_dir',
          'weave_read_file',
          'weave_browser_snapshot',
          'weave_browser_extract',
          'weave_browser_table',
          'weave_policy',
        ],
        toolsNeedingConfirmation: ['weave_run_action'],
        domainPolicy: policy,
        note: '风险动作会在 Weave 里弹出确认卡，由用户决定；AI 无法绕过。',
      })
    }

    case 'weave_run_action': {
      if (!actionRunner) return failure('动作表尚未就绪')
      const result = await actionRunner(String(input.action ?? ''), input.args ?? {})
      if (!result || result.ok === false) return failure(result?.message ?? '动作执行失败')
      return text({ ok: true, message: result.message ?? '已执行' })
    }

    default:
      return failure(`未知工具：${name}`)
  }
}

function summariseArgs(args) {
  if (!args || typeof args !== 'object') return ''
  const encoded = JSON.stringify(args)
  return encoded.length > 160 ? encoded.slice(0, 157) + '...' : encoded
}

function firstLine(result) {
  const value = result?.content?.[0]?.text
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').slice(0, 120)
}

/**
 * Dispatch a tool call and record it for the activity view.
 *
 * The activity record is the vendor-neutral form of a "tool call card": it does
 * not depend on any client's event format, because the call arrived via MCP.
 */
async function dispatch(name, args) {
  const startedAt = Date.now()
  let result
  try {
    result = await dispatchInner(name, args)
  } catch (error) {
    result = failure(String(error.message))
  }

  if (activitySink && name !== '__list_tools__') {
    try {
      activitySink({
        tool: name,
        args: summariseArgs(args),
        ok: !result?.isError,
        at: startedAt,
        durationMs: Date.now() - startedAt,
        preview: firstLine(result),
      })
    } catch {
      /* activity is best-effort */
    }
  }
  return result
}

module.exports = { TOOLS, dispatch, bind }
