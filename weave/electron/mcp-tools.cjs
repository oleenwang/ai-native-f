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

const fs = require('node:fs')
const path = require('node:path')
const fsService = require('./fs-service.cjs')
const browserDriver = require('./browser-driver.cjs')
const pluginHost = require('./plugin-host.cjs')
// 知识层的两个模块是纯 Node、不含 electron 依赖，所以能直接在这里复用：
// MCP 工具面只做参数校验与错误翻译，真正的读写逻辑全在 folder-core 里。
const eventsLog = require('./events-log.cjs')
const folderCore = require('./folder-core.cjs')
// 摄入管道同样是纯 Node：工具层只触发扫描/开关监视，遍历与差异判断在 ingest.cjs。
const ingest = require('./ingest.cjs')
// 云文档适配器：动手的仍是 browser-driver（用户眼前的网页窗格），这里只做参数校验、
// 结果翻译。规则包是文件，改规则不用重启、不用发版。
const cloudAdapter = require('./cloud-adapter.cjs')
// 全文倒排索引：同样纯 Node。工具层只做参数校验与"先建/补索引再检索"的编排，
// 切词、倒排表、打分全在 index-service.cjs 里。
const indexService = require('./index-service.cjs')
// 文件夹洞察（画像 / 重复 / 整理建议）：同样是纯 Node。工具面只做参数校验与
// allowlist 检查，真正的遍历与分析在 folder-insight.cjs。
const folderInsight = require('./folder-insight-tools.cjs')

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

/** 知识库的磁盘标志：schema_version 在，库就算建好了。 */
// 为什么不问 folder-core 要 isInitialized：那是能力层内部状态的判断，没有导出；
// 而 schema_version 是写进文件夹的公开契约（版本迁移也认它），直接探测它比绕道
// 引一个未导出函数更稳，也不会因为能力层重构而静默失配。
const KNOWLEDGE_SCHEMA_FILE = 'schema_version'

function isKnowledgeInitialized(folder) {
  return fs.existsSync(path.join(folder, eventsLog.FOLDER_DIR, KNOWLEDGE_SCHEMA_FILE))
}

/**
 * 校验 MCP 客户端传来的目录参数。
 *
 * 外部进程不能因为"这只是本地知识库工具"就绕过 allowlist：知识层能写到哪里，必须
 * 和界面里能浏览到哪里一致，否则任何一个连上的客户端都能借它往任意路径落文件。
 *
 * 绝对路径单独先查：相对路径随进程 cwd 漂移，同一个调用在两次运行里会写到不同
 * 位置，出问题时根本无从复现。
 */
function resolveFolderArg(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return { ok: false, error: '需要文件夹的绝对路径（path）' }
  if (!path.isAbsolute(value)) return { ok: false, error: `文件夹必须是绝对路径：${value}` }
  const safe = fsService.resolveSafe(value)
  if (!safe.ok) return { ok: false, error: safe.reason ?? '路径不在允许浏览的根目录内' }
  return { ok: true, path: safe.path }
}

/** 未建库时给调用方的同一句话，避免 status / search 各说各的。 */
function notInitializedMessage(folder) {
  return `文件夹 ${folder} 还没有知识库（缺少 .folder/${KNOWLEDGE_SCHEMA_FILE}）。调用 weave_folder_init 即可创建；它只在本机建索引，不依赖任何 AI 产品。`
}

// 工具定义不在这里手写：名字、说明、参数 schema 全部来自 contract/operations.json
// 的生成物（tools/gen-contract.mjs）。运行时状态与分发留在本文件。
const { TOOLS, READ_ONLY_TOOLS, CONFIRMATION_TOOLS } = require('./generated/mcp-tools.generated.cjs')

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

    /* ---- 文件夹知识库域 -------------------------------------------------
     * 所有路径先过 resolveFolderArg（绝对路径 + allowlist），再交给
     * folder-core / events-log。这里不重新实现哈希链或投影：知识层的正确性
     * 只该有一个出处，工具层只负责把异常翻译成调用方能读懂的答复。
     * ------------------------------------------------------------------ */

    case 'weave_folder_init': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      // 只给真实存在的目录建库：外部客户端把路径写错一个字母就凭空造出一串
      // 目录，比直接报错难收拾得多。
      if (!fs.existsSync(target.path)) return failure(`目录不存在：${target.path}`)
      if (!fs.statSync(target.path).isDirectory()) return failure(`不是目录：${target.path}`)

      const result = folderCore.initFolder(target.path)
      return text({
        ok: true,
        folder: result.folder,
        schemaVersion: result.schemaVersion,
        created: result.created,
        headSeq: result.headSeq,
        merkleRoot: result.merkleRoot,
        note: '知识库写在文件夹内的 .folder/。它是这个文件夹自带的索引，不依赖任何 AI 产品。',
      })
    }

    case 'weave_folder_status': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      if (!isKnowledgeInitialized(target.path)) {
        // 未建库是正常状态而不是错误：调用方（尤其是自动化的 AI 客户端）需要
        // 一个能直接读的答案，而不是一条异常。
        return text({
          folder: target.path,
          initialized: false,
          schemaVersion: null,
          headSeq: 0,
          merkleRoot: eventsLog.ZERO_HASH,
          counts: { created: 0, updated: 0, deleted: 0, moved: 0, other: 0, total: 0, live: 0 },
          message: notInitializedMessage(target.path),
        })
      }

      try {
        const state = folderCore.folderState(target.path)
        return text({ folder: target.path, initialized: true, ok: true, ...state })
      } catch (error) {
        // 链断了也要回答"现在是什么状况"：告诉调用方断在哪，比抛一个笼统的
        // 错误、让人以为路径写错更有用。ok:false 明确表示状态不可信。
        return text({
          folder: target.path,
          initialized: true,
          ok: false,
          brokenAt: error.brokenAt ?? null,
          reason: error.reason ?? 'unknown',
          message: error.message,
        })
      }
    }

    case 'weave_folder_record': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      const type = String(input.type ?? '').trim()
      if (!type) return failure('需要事件类型（type），例如 file.created')

      // payload 必须是对象：哈希链对 JSON 序列化结果求哈希，标量会让不同调用
      // 产生难以预料的序列化差异。
      const payload =
        input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
          ? input.payload
          : {}

      let event
      try {
        event = folderCore.recordEvent(target.path, type, payload)
      } catch (error) {
        // folder-core 负责"事件能落地"（读取失败、JSON 坏行都会在这里抛）；
        // 链的完整性由 weave_folder_verify 负责，工具层不重复全量校验——
        // 每次追加都扫一遍日志，日志一长就变成平方复杂度。
        return failure(`写入失败：${error.message}`)
      }

      return text({
        ok: true,
        folder: target.path,
        event: {
          seq: event.seq,
          at: event.at,
          type: event.type,
          payloadHash: event.payloadHash,
          prevHash: event.prevHash,
        },
      })
    }

    case 'weave_folder_search': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      const query = String(input.query ?? '').trim()
      if (!query) return failure('需要检索词（query）')

      if (!isKnowledgeInitialized(target.path)) {
        return text({
          folder: target.path,
          initialized: false,
          query,
          includeDeleted: false,
          count: 0,
          results: [],
          message: notInitializedMessage(target.path),
        })
      }

      const includeDeleted = input.includeDeleted === true
      let results
      try {
        results = folderCore.searchFiles(target.path, query, { includeDeleted })
      } catch (error) {
        // 检索要读投影，而重建投影的前提是链可信；链坏了就明确失败，不给
        // 一份可能已被篡改"洗白"的结果。
        return failure(`检索失败：${error.message}`)
      }

      return text({
        folder: target.path,
        initialized: true,
        query,
        includeDeleted,
        count: results.length,
        // 工具结果要有上限：一次 MCP 调用不该把几万条路径塞进模型上下文。
        results: results.slice(0, 200),
      })
    }

    case 'weave_folder_verify': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      if (!isKnowledgeInitialized(target.path)) {
        return text({
          folder: target.path,
          initialized: false,
          ok: true,
          count: 0,
          headSeq: 0,
          merkleRoot: eventsLog.ZERO_HASH,
          message: '尚未建库，没有事件日志可校验。',
        })
      }

      const report = eventsLog.verify(target.path)
      return text({
        folder: target.path,
        initialized: true,
        ok: report.ok,
        count: report.count,
        headSeq: report.headSeq,
        merkleRoot: report.merkleRoot,
        ...(report.ok
          ? {}
          : { brokenAt: report.brokenAt, reason: report.reason, detail: report.detail ?? null }),
        note: report.ok
          ? '哈希链完整：每条事件的 payload 与链接都对得上。'
          : `第 ${report.brokenAt} 条事件与链对不上：历史被改过或被截断，状态不可信。`,
      })
    }

    case 'weave_folder_scan': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      // 与 init 同一条底线：只扫描真实存在的目录。路径写错一个字母就凭空建库，
      // 比直接报错难收拾得多。
      if (!fs.existsSync(target.path)) return failure(`目录不存在：${target.path}`)
      if (!fs.statSync(target.path).isDirectory()) return failure(`不是目录：${target.path}`)

      try {
        const result = await ingest.scanFolder(target.path, {
          maxEntries: input.maxEntries,
          extractText: input.extractText === true,
        })
        const touched = result.created + result.updated + result.deleted
        return text({
          ...result,
          note:
            touched > 0
              ? `已把 ${result.events} 条差异写进 .folder/events.log，并重建了投影。`
              : '磁盘与投影一致，没有写任何事件（幂等）。',
        })
      } catch (error) {
        // 链断了、目录被拔掉都会走到这里；工具层只翻译，不替能力层决定怎么修。
        return failure(`扫描失败：${error.message}`)
      }
    }

    case 'weave_folder_watch': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      // 关闭不要检查目录是否存在：文件夹可能已经被删/拔掉，此时更要能把监视停掉。
      const enabled = input.enabled !== false
      try {
        if (!enabled) return text(ingest.setWatching(target.path, false))
        if (!fs.existsSync(target.path)) return failure(`目录不存在：${target.path}`)
        if (!fs.statSync(target.path).isDirectory()) return failure(`不是目录：${target.path}`)
        const result = ingest.setWatching(target.path, true, { intervalMs: input.intervalMs })
        return text({
          ...result,
          note: '轮询在 Weave 进程内进行（不用 fs.watch），关闭 Weave 后监视随之停止。',
        })
      } catch (error) {
        return failure(`开关监视失败：${error.message}`)
      }
    }

    /* ---- 云文档适配器域 --------------------------------------------------
     * 规则包是文件，所以这里只做的事：校验路径（绝对路径 + allowlist）、把
     * needs-human / empty-extract 这类"不是错误的失败"翻译成调用方读得懂的答复。
     * 抽取、切块、幂等、事件写入全在 cloud-adapter.cjs 里，工具层不重复实现。
     * ------------------------------------------------------------------ */

    case 'weave_adapters_list': {
      const registry = cloudAdapter.listAdapters()
      return text({
        directories: registry.dirs,
        count: registry.adapters.length,
        // 只透出决定行为与可解释性的字段；notes 用来解释"这个站点为什么抽不到"。
        adapters: registry.adapters.map((adapter) => ({
          id: adapter.id,
          name: adapter.name,
          match: adapter.match,
          source: adapter.source,
          extractKind: adapter.extract?.kind ?? 'article',
          settleMs: adapter.settleMs,
          ...(adapter.notes ? { notes: adapter.notes } : {}),
          path: adapter.path,
        })),
        ...(registry.overrides.length ? { overrides: registry.overrides } : {}),
        ...(registry.errors.length ? { errors: registry.errors } : {}),
        note: '同名 id 的用户规则包会覆盖内置规则包；match 只支持 `*` 通配符。',
      })
    }

    case 'weave_ingest_url': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      // 与 scan / init 同一条底线：只摄入到真实存在的目录，路径写错不凭空建库。
      if (!fs.existsSync(target.path)) return failure(`目录不存在：${target.path}`)
      if (!fs.statSync(target.path).isDirectory()) return failure(`不是目录：${target.path}`)

      let result
      try {
        result = await cloudAdapter.ingestUrl(target.path, String(input.url ?? ''), {
          adapterId: input.adapterId,
          settleMs: input.settleMs,
        })
      } catch (error) {
        // 路径不在 allowlist、事件链断裂等：翻译成调用方能读懂的失败，不抛异常。
        return failure(`摄入失败：${error.message}`)
      }

      // 人机验证不是错误，是"需要人接手"：作为结构化结果返回（isError:false），
      // 让 AI 能据此请用户操作，而不是把它当成一次失败重试到死。
      if (result.needsHuman) {
        return text({
          ...result,
          hint: '请在同一窗格完成验证/登录后重新调用 weave_ingest_url；登录态与验证结果留在同一个持久会话里。',
        })
      }
      if (!result.ok) {
        // empty-extract 是"抽不到正文"的诚实结论，说清楚而不是笼统报错。
        return failure(result.message ?? result.error ?? '摄入失败')
      }
      return text({
        ...result,
        note: result.unchanged
          ? '正文与上一次摄入完全一致（内容哈希相同），没有写新事件。'
          : `已写入 .folder/events.log 的 doc.ingested 事件（第 ${result.seq} 条，版本 ${result.version}）。`,
      })
    }

    /* ---- 文件夹洞察域 ------------------------------------------------------
     * 让 AI 能"看懂"一个文件夹，而不只是列出它。三个工具都是 read-only：
     * 建议只给方案，动手要走动作表的确认流程。
     * ------------------------------------------------------------------ */
    case 'weave_folder_profile':
    case 'weave_folder_duplicates':
    case 'weave_folder_suggest': {
      return folderInsight.run(name, input)
    }

    case 'weave_folder_docs': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      let docs
      try {
        docs = cloudAdapter.listDocs(target.path)
      } catch (error) {
        return failure(`读取文档列表失败：${error.message}`)
      }
      return text({ folder: target.path, ...docs })
    }

    /* ---- 全文倒排索引域 --------------------------------------------------
     * 索引是派生物：工具层只做"先建 / 补水位线 / 再检索"的编排与参数校验，切词、
     * 倒排表、打分全在 index-service.cjs。未建库时和 weave_folder_search 一样给
     * 提示，不替调用方凭空建库——路径写错一个字母就落一层 .folder 的坑。
     * ------------------------------------------------------------------ */

    case 'weave_index_build': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      if (!isKnowledgeInitialized(target.path)) {
        return text({
          folder: target.path,
          initialized: false,
          built: false,
          message: notInitializedMessage(target.path),
        })
      }
      if (!fs.existsSync(target.path)) return failure(`目录不存在：${target.path}`)

      // 可选：先抽正文。没有 file.content 事件索引必然是空的；与其返回一个
      // docCount:0 让调用方猜，不如让它一次调用就把正文与索引一起拿到。
      if (input.extractText === true) {
        try {
          await ingest.scanFolder(target.path, { extractText: true })
        } catch (error) {
          return failure(`抽取正文失败：${error.message}`)
        }
      }

      try {
        const built = indexService.buildIndex(target.path)
        return text({
          ...built,
          note: built.docCount
            ? `倒排索引已重建：${built.docCount} 篇文档 / ${built.termCount} 个 term，写在 .folder/index.json。`
            : '索引是空的：事件日志里还没有 file.content 或 doc.ingested 正文。先 weave_folder_scan（extractText:true）或 weave_ingest_url。',
        })
      } catch (error) {
        // 链断了同样要明确失败：拿被篡改的日志建索引等于把篡改洗进检索结果。
        return failure(`建索引失败：${error.message}`)
      }
    }

    case 'weave_index_search': {
      const target = resolveFolderArg(input.path)
      if (!target.ok) return failure(target.error)

      const query = String(input.query ?? '').trim()
      if (!query) return failure('需要检索词（query）')

      if (!isKnowledgeInitialized(target.path)) {
        return text({
          folder: target.path,
          initialized: false,
          query,
          count: 0,
          results: [],
          message: notInitializedMessage(target.path),
        })
      }

      // 先建后补：索引不存在就建，落后于日志头就增量补齐。searchIndex 本身是纯读的，
      // 写盘只发生在这里，读工具的副作用因此只有一个可解释的出处。
      let prepared = null
      try {
        const status = indexService.indexStatus(target.path)
        if (!status.built) prepared = { action: 'built', ...indexService.buildIndex(target.path) }
        else if (status.stale) prepared = { action: 'updated', ...indexService.updateIndex(target.path) }
      } catch (error) {
        return failure(`准备索引失败：${error.message}`)
      }

      const limit = Number.isFinite(Number(input.limit)) ? Number(input.limit) : indexService.LIMITS.maxResults
      let results
      try {
        results = indexService.searchIndex(target.path, query, { limit })
      } catch (error) {
        return failure(`检索失败：${error.message}`)
      }

      return text({
        folder: target.path,
        initialized: true,
        query,
        count: results.length,
        ...(prepared ? { index: prepared } : {}),
        results,
        note: results.length
          ? 'score 是 idf × 覆盖率 ÷ 长度归一；snippet 是命中位置前后各 60 字符。'
          : '索引里没有命中项：中文按二元组召回（两个字以上更容易命中），英文按整词与二元组双路。',
      })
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
        // 这份名单来自契约里的 op.readOnly，和工具定义同源，不再各写一份。
        readOnlyTools: READ_ONLY_TOOLS,
        toolsNeedingConfirmation: CONFIRMATION_TOOLS,
        domainPolicy: policy,
        note: '风险动作会在 Weave 里弹出确认卡，由用户决定；AI 无法绕过。',
      })
    }

    case 'weave_run_action': {
      if (!actionRunner) return failure('动作表尚未就绪')
      const result = await actionRunner(String(input.action ?? ''), input.args ?? {})
      // 偏差不是失败：操作可能已经成功，但和确认卡上看到的不一样，必须原样带给调用方。
      const divergence = Array.isArray(result?.divergence) ? result.divergence : []
      if (!result || result.ok === false) {
        return failure([result?.message ?? '动作执行失败', ...divergence].join('\n'))
      }
      return text({
        ok: true,
        message: result.message ?? '已执行',
        ...(divergence.length ? { divergence } : {}),
      })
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
