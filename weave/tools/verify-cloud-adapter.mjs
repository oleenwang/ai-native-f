// M6 云文档适配器验收：真开 Electron 网页窗格，走完整链路把本地"假文档站"摄入进
// 文件夹自带的知识库。
//
//   this client -> weave-mcp.cjs (stdio) -> loopback bridge -> the running app
//               -> mcp-tools.cjs -> cloud-adapter.cjs -> browser-driver (真实 webview)
//               -> folder-core / events-log
//
// 为什么必须真开窗格：浏览能力长在用户眼前的 `<webview>` 上（不是隐藏的 Playwright），
// 只有走一遍真实窗格，才能证明"导航 → 挑战检测 → 抽正文 → 切块 → 写事件"这条链在
// 应用里真的成立。纯函数部分（通配符 / 切块 / 哈希）在启动应用之前直接 require 被测
// 模块单测——它们不应该靠一次 Electron 启动来间接证明。
//
// 覆盖：
//   1. 规则包：内置 3 个（generic-article 兜底 / google-docs / feishu-doc）、`*` 通配符、
//      具体度优先、用户同名 id 覆盖内置；
//   2. 抽取：本地 fixture 的标题 / 段落 / 表格行真的进了 chunk，且每块 ≤1200 字符、
//      不切断句子；
//   3. 事件：doc.ingested 落进 .folder/events.log，哈希链可校验；
//   4. 幂等：同一 url 重复摄入 unchanged:true 且零新事件；改内容后产生新版本；
//   5. needs-human：fixture 返回类 Cloudflare 挑战页时只检测、不绕过、不写事件；
//   6. empty-extract：只有 canvas 的页面抽不到正文时如实返回空并说明；
//   7. 没有可用网页窗格时给出明确错误，而不是假装成功。
//
//   node tools/verify-cloud-adapter.mjs
//
// 退出码即结论：全过 0，有失败 1。

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { removeDirWithRetry } from './test-utils.mjs'
import { userDataPath } from './suite-env.mjs'

const require = createRequire(import.meta.url)
// 纯函数直接单测：cloud-adapter 顶层只依赖纯 Node 模块（browser-driver 是懒加载的），
// 所以脱离桌面壳也能 require。这里只用它验证切块/通配符公式，事件读写仍走应用里的
// 真实工具，不靠"被检查的模块自己检查自己"。
const cloudAdapter = require('../electron/cloud-adapter.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const mcpEntry = path.join(weaveRoot, 'weave-mcp.cjs')
// userData 放系统临时目录：不进仓库、不会让 git status 变脏。适配器目录用
// WEAVE_ADAPTERS_DIR 指到临时目录，验收绝不会碰用户真实的 <Documents>/Weave/adapters。
const userData = userDataPath(os.tmpdir(), 'weave-cloud-adapter-userdata')
const outDir = path.join(weaveRoot, 'shots')

const CHUNK_LIMIT = 1200
const ZERO_HASH = '0'.repeat(64)
const NEW_TOOLS = ['weave_adapters_list', 'weave_ingest_url', 'weave_folder_docs']

fs.mkdirSync(outDir, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ---------------------------------------------------------------------------
 * 一、纯函数：规则包格式、通配符、切块、内容哈希
 * ------------------------------------------------------------------------- */

function unitChecks() {
  console.log('--- 纯函数：规则包 / 通配符 / 切块 ---')

  check(
    'chunk 上限就是 1200 字符',
    cloudAdapter.CHUNK_LIMIT === CHUNK_LIMIT,
    `CHUNK_LIMIT=${cloudAdapter.CHUNK_LIMIT}`,
  )

  // `*` 通配符：任意长度、可空；不做 glob 依赖。
  const wildcardCases = [
    ['https://docs.google.com/document/*', 'https://docs.google.com/document/d/abc/edit', true],
    ['*', 'https://any.example.com/whatever?q=1#frag', true],
    ['https://*.feishu.cn/docx/*', 'https://acme.feishu.cn/docx/AbCdEf', true],
    ['https://*.larksuite.com/docx/*', 'https://acme.larksuite.com/docx/AbCdEf', true],
    ['https://*.feishu.cn/docx/*', 'https://feishu.cn/docx/AbCdEf', false],
    ['https://docs.google.com/document/*', 'https://docs.google.com/spreadsheets/d/abc', false],
  ]
  const wildcardFailures = wildcardCases.filter(
    ([pattern, url, expected]) => cloudAdapter.wildcardMatch(pattern, url) !== expected,
  )
  check(
    'match 通配符只认 `*`：任意长度、可空、不误匹配其他站点',
    wildcardFailures.length === 0,
    wildcardFailures.length
      ? wildcardFailures.map(([pattern, url]) => `${pattern} × ${url}`).join('; ')
      : `${wildcardCases.length} 例`,
  )

  // 具体度优先：generic（"*"，具体度 0）永远排在后面，与数组顺序无关。
  const specific = {
    ...cloudAdapter.validateAdapter({
      id: 'site-x',
      name: '站点 X',
      match: ['https://example.com/*'],
      extract: { kind: 'article' },
    }).adapter,
    source: 'builtin',
  }
  const generic = {
    ...cloudAdapter.validateAdapter({
      id: 'generic-article',
      name: '通用网页正文',
      match: ['*'],
      extract: { kind: 'article' },
    }).adapter,
    source: 'builtin',
  }
  const userSame = {
    ...cloudAdapter.validateAdapter({
      id: 'site-y',
      name: '站点 Y',
      match: ['https://example.com/*'],
      extract: { kind: 'article' },
    }).adapter,
    source: 'user',
  }
  check(
    'findAdapter 按具体度选规则：专用规则胜过兜底（与数组顺序无关）',
    cloudAdapter.findAdapter('https://example.com/a', [generic, specific])?.id === 'site-x' &&
      cloudAdapter.findAdapter('https://other.example.org/a', [specific, generic])?.id ===
        'generic-article',
  )
  check(
    '同具体度时用户规则包优先',
    cloudAdapter.findAdapter('https://example.com/a', [userSame, specific])?.source === 'user',
  )

  // 规则包校验：坏规则要说清哪里坏，而不是静默忽略。
  const badKind = cloudAdapter.validateAdapter({
    id: 'bad',
    name: '坏规则',
    match: ['*'],
    extract: { kind: 'magic' },
  })
  const noMatch = cloudAdapter.validateAdapter({ id: 'bad2', name: '缺 match', extract: { kind: 'article' } })
  check(
    'validateAdapter 拒绝非法规则并说明原因',
    badKind.ok === false &&
      badKind.errors.some((error) => error.includes('article')) &&
      noMatch.ok === false &&
      noMatch.errors.some((error) => error.includes('match')),
    `${badKind.errors?.[0] ?? ''} / ${noMatch.errors?.[0] ?? ''}`,
  )

  // 切块：长段落按句子边界切，不切断句子；每块 ≤1200；内容不丢。
  const longParagraph = '这是用来验证切块边界的一句话。'.repeat(120)
  const longResult = cloudAdapter.chunkArticle([{ kind: 'paragraph', text: longParagraph }])
  const longChunks = longResult.chunks
  check(
    'chunkArticle 把超长段落切成 ≤1200 的块，且每块结束在句子边界',
    longChunks.length >= 2 &&
      longChunks.every((chunk) => chunk.text.length <= CHUNK_LIMIT && chunk.text.endsWith('。')) &&
      longChunks.map((chunk) => chunk.index).join(',') ===
        longChunks.map((_, index) => index).join(','),
    `${longChunks.length} 块，最长 ${Math.max(...longChunks.map((chunk) => chunk.text.length))} 字符`,
  )
  check(
    '切块不丢内容（去掉空白后首尾一致）',
    longChunks
      .map((chunk) => chunk.text)
      .join('')
      .replace(/\s+/g, '') === longParagraph.replace(/\s+/g, ''),
  )

  // 标题作为章节：切块时换标题要落块，后续块带新标题；标题进哈希。
  const withHeadings = cloudAdapter.chunkArticle([
    { kind: 'heading', text: '第一章' },
    { kind: 'paragraph', text: '甲段。' },
    { kind: 'heading', text: '第二章' },
    { kind: 'paragraph', text: '乙段。' },
  ])
  check(
    'chunkArticle 把标题作为章节元数据（换标题即换块）',
    withHeadings.chunks.length === 2 &&
      withHeadings.chunks[0]?.heading === '第一章' &&
      withHeadings.chunks[1]?.heading === '第二章' &&
      withHeadings.chunks.every((chunk) => !chunk.text.includes('第一章')),
    withHeadings.chunks.map((chunk) => `${chunk.heading}:${chunk.text}`).join(' | '),
  )
  const renamed = withHeadings.chunks.map((chunk, index) =>
    index === 0 ? { ...chunk, heading: '改过的第一章' } : chunk,
  )
  check(
    '内容哈希包含章节标题：正文相同、标题不同 = 两个版本',
    cloudAdapter.contentHashOf(withHeadings.chunks) !== cloudAdapter.contentHashOf(renamed) &&
      /^[0-9a-f]{64}$/.test(cloudAdapter.contentHashOf(withHeadings.chunks)),
  )
}

/* ---------------------------------------------------------------------------
 * 二、fixture：本地"假文档站"
 * ------------------------------------------------------------------------- */

const SENTENCE = '云文档适配器把网页正文抽取成知识库记录，并按段落切块。'
let mode = 'v1'

/** 造一版文档。段落足够长，必然跨多个 chunk；表格用来证明表格行并入正文。 */
function docHtml(version, title) {
  const tag = version === 'v2' ? '（第二版）' : ''
  const paragraphs = (from, to) =>
    Array.from(
      { length: to - from + 1 },
      (_, index) =>
        `<p>第 ${from + index} 段${tag}。${SENTENCE.repeat(5)}本段标记 MARK-${from + index}。</p>`,
    ).join('\n')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body>
  <main id="doc-main">
    <h1>${title}</h1>
    <h2>第一章：适配器</h2>
    ${paragraphs(1, 5)}
    <table>
      <thead><tr><th>能力</th><th>说明</th></tr></thead>
      <tbody>
        <tr><td>表格单元格标记 TABLE-CELL-ROW</td><td>表格行应并入正文</td></tr>
      </tbody>
    </table>
    <h2>第二章：幂等与版本</h2>
    ${paragraphs(6, 10)}
  </main>
</body></html>`
}

function canvasHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Canvas 渲染文档</title></head>
<body><div id="app"><canvas width="600" height="400"></canvas></div></body></html>`
}

function challengeHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Just a moment...</title></head>
<body>
  <div id="cf-challenge-running">Checking your browser before accessing.</div>
  <script>window.__cf_chl_opt = { ray: 'test' };</script>
</body></html>`
}

/* ---------------------------------------------------------------------------
 * 三、Electron + MCP 客户端（写法照抄 tools/verify-mcp.mjs / verify-mcp-knowledge.mjs）
 * ------------------------------------------------------------------------- */

function startApp(env) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData, ...env }
    delete childEnv.ELECTRON_RUN_AS_NODE
    delete childEnv.ELECTRON_NO_ATTACH_CONSOLE

    const child = spawn(electronExe, [mainEntry], {
      cwd: weaveRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        reject(new Error('app did not report MCP readiness'))
      }
    }, 45000)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (/WEAVE_MCP_READY/.test(chunk) && !settled) {
        settled = true
        clearTimeout(timer)
        resolve(child)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => {
      const text = d.toString()
      if (/Error|error/.test(text) && !/cache/i.test(text)) process.stderr.write(`  [app] ${text}`)
    })
  })
}

function startMcpClient() {
  const child = spawn(process.execPath, [mcpEntry], {
    cwd: weaveRoot,
    env: { ...process.env, WEAVE_USERDATA: userData },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const pending = new Map()
  let nextId = 1
  let buffer = ''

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
  child.stderr.on('data', (d) => process.stderr.write(`  [mcp] ${d}`))

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`timeout waiting for ${method}`))
        }
      }, 20000)
    })

  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  return { child, request, notify }
}

async function call(client, name, args) {
  const result = await client.request('tools/call', { name, arguments: args })
  const raw = result?.content?.[0]?.text ?? ''
  let json = null
  try {
    json = JSON.parse(raw)
  } catch {
    /* 错误答复是纯文本 */
  }
  return { result, raw, json, isError: result?.isError === true }
}

/** 直接读 events.log 原文，不复用被检查模块的读取逻辑。 */
function eventsOf(folder) {
  const file = path.join(folder, '.folder', 'events.log')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

function docEventsOf(folder) {
  return eventsOf(folder).filter((event) => event.type === 'doc.ingested')
}

/**
 * 轮询到网页窗格真的可驱动（webview 挂载 + registerPane 完成）。
 *
 * 45 秒而不是 20 秒：webview 挂载 + guest 注册在整机负载高的时候会明显变慢，
 * 而这条用例前面刚跑完十几个套件。曾出现过「单独跑 44/44、在回归里 23/44」
 * 的差异，就是等待窗口太短。
 *
 * 中途会**重新发一次 web.open**：窗格可能已被前面的动作顶掉，只等不会自己回来。
 */
async function waitForPane(client, reopen) {
  const deadline = Date.now() + 45000
  let last = null
  let reopened = false
  while (Date.now() < deadline) {
    last = await call(client, 'weave_browser_snapshot', {})
    if (!last.isError && last.json?.ok !== false) return last
    const waited = 45000 - (deadline - Date.now())
    if (!reopened && waited > 12000 && typeof reopen === 'function') {
      reopened = true
      await reopen()
    }
    await sleep(400)
  }
  return last
}

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)

  unitChecks()

  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  // 样本目录与适配器目录都放系统临时目录（位于 home 之下，因此落在 fs-service 的允许根里）。
  const sampleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-cloud-adapter-'))
  const vault = path.join(sampleRoot, 'vault')
  const adaptersDir = path.join(sampleRoot, 'adapters')
  fs.mkdirSync(vault, { recursive: true })

  // fixture 站：所有站点内容都在本进程里，重复、可控、不联网。
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname
    let html
    if (mode === 'challenge') html = challengeHtml()
    else if (pathname === '/canvas') html = canvasHtml()
    else if (pathname === '/doc2') html = docHtml('v1', 'Weave 云文档测试（第二篇）')
    else html = docHtml(mode, 'Weave 云文档测试')
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    })
    response.end(html)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const fixtureBase = `http://127.0.0.1:${server.address().port}`
  const docUrl = `${fixtureBase}/doc`

  console.log(`fixture: ${fixtureBase}`)
  console.log(`sample folder: ${vault}`)
  console.log('launching Weave…')

  const app = await startApp({ WEAVE_ADAPTERS_DIR: adaptersDir })
  const client = startMcpClient()

  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'weave-cloud-adapter-selftest', version: '0.1.0' },
    })
    check('MCP initialize succeeds', Boolean(init.protocolVersion), init.protocolVersion)
    client.notify('notifications/initialized', {})

    // --- 工具面 ----------------------------------------------------------
    const list = await client.request('tools/list', {})
    const tools = list.tools ?? []
    const names = tools.map((tool) => tool.name)
    const missing = NEW_TOOLS.filter((name) => !names.includes(name))
    check(
      'tools/list 广告了 weave_adapters_list / weave_ingest_url / weave_folder_docs',
      missing.length === 0,
      missing.length ? `缺 ${missing.join(', ')}` : NEW_TOOLS.join(', '),
    )
    check(
      '工具名全局不重复',
      new Set(names).size === names.length,
      `${new Set(names).size}/${names.length} 唯一`,
    )

    // --- 规则包 ----------------------------------------------------------
    const adaptersCall = await call(client, 'weave_adapters_list', {})
    const adapters = adaptersCall.json?.adapters ?? []
    const byId = new Map(adapters.map((adapter) => [adapter.id, adapter]))
    check(
      '内置规则包有 3 个：generic-article / google-docs / feishu-doc',
      adaptersCall.json?.count >= 3 &&
        ['generic-article', 'google-docs', 'feishu-doc'].every((id) => byId.has(id)) &&
        adapters
          .filter((adapter) => ['generic-article', 'google-docs', 'feishu-doc'].includes(adapter.id))
          .every((adapter) => adapter.source === 'builtin'),
      `${adaptersCall.json?.count} 个: ${[...byId.keys()].join(', ')}`,
    )
    check(
      'generic-article 是兜底：match 为 ["*"]',
      JSON.stringify(byId.get('generic-article')?.match) === JSON.stringify(['*']),
      JSON.stringify(byId.get('generic-article')?.match),
    )
    const googleMatch = byId.get('google-docs')?.match ?? []
    const feishuMatch = byId.get('feishu-doc')?.match ?? []
    check(
      'google-docs 匹配 docs.google.com/document/*，feishu-doc 匹配 feishu.cn 与 larksuite.com',
      googleMatch.includes('https://docs.google.com/document/*') &&
        feishuMatch.includes('https://*.feishu.cn/docx/*') &&
        feishuMatch.includes('https://*.larksuite.com/docx/*'),
      `google=${googleMatch.join(',')} feishu=${feishuMatch.join(',')}`,
    )
    check(
      'weave_adapters_list 同时给出内置/用户目录与规则来源',
      typeof adaptersCall.json?.directories?.builtin === 'string' &&
        typeof adaptersCall.json?.directories?.user === 'string' &&
        adapters.every((adapter) => adapter.source === 'builtin' || adapter.source === 'user'),
      `builtin=${adaptersCall.json?.directories?.builtin} user=${adaptersCall.json?.directories?.user}`,
    )

    // --- 没有窗格：必须明确报错 ------------------------------------------
    const noPane = await call(client, 'weave_ingest_url', { path: vault, url: docUrl })
    check(
      '没有可用网页窗格时 ingest 给出明确错误（不假装成功）',
      noPane.isError === true && /窗格/.test(noPane.raw),
      noPane.raw.replace(/\s+/g, ' ').slice(0, 90),
    )
    check(
      '失败时没有写任何事件（没有 .folder/events.log 或为空）',
      eventsOf(vault).length === 0,
      `events=${eventsOf(vault).length}`,
    )

    const freshDocs = await call(client, 'weave_folder_docs', { path: vault })
    check(
      '未建库时 weave_folder_docs 返回空列表和提示（不是错误）',
      freshDocs.isError === false &&
        freshDocs.json?.initialized === false &&
        freshDocs.json?.count === 0 &&
        Array.isArray(freshDocs.json?.docs),
      freshDocs.raw.replace(/\s+/g, ' ').slice(0, 90),
    )

    // --- 开一个真实网页窗格，摄入第一版 ----------------------------------
    const opened = await call(client, 'weave_run_action', {
      action: 'web.open',
      args: { url: docUrl },
    })
    check(
      '通过共享动作表 web.open 打开真实网页窗格',
      opened.isError === false && opened.json?.ok === true,
      opened.raw.replace(/\s+/g, ' ').slice(0, 80),
    )
    const snapshot = await waitForPane(client, () =>
      call(client, 'weave_run_action', { action: 'web.open', args: { url: docUrl } }),
    )
    check(
      '网页窗格已可驱动，并且加载的是 fixture 文档',
      Boolean(snapshot) &&
        snapshot.isError === false &&
        String(snapshot.raw).includes('Weave 云文档测试'),
      snapshot ? `${String(snapshot.raw).length} chars` : 'no pane',
    )

    const first = await call(client, 'weave_ingest_url', { path: vault, url: docUrl, settleMs: 300 })
    const firstJson = first.json ?? {}
    check(
      'generic-article 兜底摄入成功：ok / adapterId / title / chunkCount / url',
      first.isError === false &&
        firstJson.ok === true &&
        firstJson.unchanged === false &&
        firstJson.adapterId === 'generic-article' &&
        firstJson.title === 'Weave 云文档测试' &&
        firstJson.chunkCount >= 2 &&
        firstJson.url === docUrl,
      `adapter=${firstJson.adapterId} chunks=${firstJson.chunkCount} title=${firstJson.title} v=${firstJson.version}`,
    )

    // --- 事件落库：doc.ingested 的 payload 形态 --------------------------
    const eventsAfterFirst = eventsOf(vault)
    const docEvent = docEventsOf(vault)[0]
    const payload = docEvent?.payload ?? {}
    check(
      '事件落到 .folder/events.log：seq 1 / type doc.ingested',
      eventsAfterFirst.length === 1 &&
        docEvent?.seq === 1 &&
        docEvent?.type === 'doc.ingested',
      `events=${eventsAfterFirst.length} seq=${docEvent?.seq} type=${docEvent?.type}`,
    )
    check(
      'payload 含 url / title / adapterId / chunks / contentHash / version',
      payload.url === docUrl &&
        payload.title === 'Weave 云文档测试' &&
        payload.adapterId === 'generic-article' &&
        Array.isArray(payload.chunks) &&
        payload.chunks.length === firstJson.chunkCount &&
        /^[0-9a-f]{64}$/.test(String(payload.contentHash)) &&
        payload.version === 1,
      `chunks=${payload.chunks?.length} hash=${String(payload.contentHash).slice(0, 12)}… v=${payload.version}`,
    )
    const chunkList = Array.isArray(payload.chunks) ? payload.chunks : []
    // "不切断句子"的可验证形态：每个段落的首尾标记必须落在同一个 chunk 里。
    // （块末可能是表格行而不是句号，所以不能简单断言每块都以 '。' 结尾。）
    const paragraphNotCut = Array.from({ length: 10 }, (_, index) => index + 1).every((number) => {
      const holder = chunkList.find((chunk) => chunk.text.includes(`第 ${number} 段`))
      return Boolean(holder) && holder.text.includes(`MARK-${number}`)
    })
    check(
      'chunk 切分合理：每块 ≤1200、按顺序编号、没有段落被切断',
      chunkList.length >= 2 &&
        chunkList.every(
          (chunk) => typeof chunk.text === 'string' && chunk.text.length <= CHUNK_LIMIT,
        ) &&
        chunkList.map((chunk) => chunk.index).join(',') ===
          chunkList.map((_, index) => index).join(',') &&
        paragraphNotCut,
      `${chunkList.length} 块，最长 ${Math.max(...chunkList.map((chunk) => chunk.text.length))} 字符`,
    )
    const joinedText = chunkList.map((chunk) => chunk.text).join('\n')
    check(
      '正文全覆盖：10 段标记与表格行都进了 chunk（不丢内容）',
      Array.from({ length: 10 }, (_, index) => `MARK-${index + 1}`).every((mark) =>
        joinedText.includes(mark),
      ) && joinedText.includes('TABLE-CELL-ROW'),
      `marks=${Array.from({ length: 10 }, (_, index) => joinedText.includes(`MARK-${index + 1}`)).filter(Boolean).length}/10`,
    )
    check(
      '标题作为章节保留：chunk 带 heading 元数据',
      chunkList.some((chunk) => chunk.heading === '第一章：适配器') &&
        chunkList.some((chunk) => chunk.heading === '第二章：幂等与版本'),
      [...new Set(chunkList.map((chunk) => chunk.heading).filter(Boolean))].join(' / '),
    )
    // 独立重算内容哈希：验证"chunks 拼接后 sha256"这个公开公式，而不是信任返回值。
    const canonical = chunkList
      .map((chunk) => (chunk.heading ? `${chunk.heading}\n` : '') + chunk.text)
      .join('\n\n')
    const recomputed = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
    check(
      'contentHash 可独立复算（chunks 拼接后 sha256）',
      recomputed === payload.contentHash,
      `${recomputed.slice(0, 12)}…`,
    )

    const chainAfterFirst = await call(client, 'weave_folder_verify', { path: vault })
    check(
      '摄入后事件哈希链完整（verify: count 1 / headSeq 1）',
      chainAfterFirst.json?.ok === true &&
        chainAfterFirst.json?.count === 1 &&
        chainAfterFirst.json?.headSeq === 1,
      `ok=${chainAfterFirst.json?.ok} count=${chainAfterFirst.json?.count}`,
    )

    // --- 幂等：同一 url 重复摄入 -----------------------------------------
    const again = await call(client, 'weave_ingest_url', { path: vault, url: docUrl, settleMs: 300 })
    check(
      '重复摄入 unchanged:true，且不写新事件（幂等靠内容哈希，不靠 url）',
      again.isError === false &&
        again.json?.ok === true &&
        again.json?.unchanged === true &&
        again.json?.chunkCount === firstJson.chunkCount &&
        eventsOf(vault).length === 1,
      `unchanged=${again.json?.unchanged} events=${eventsOf(vault).length} seq=${again.json?.seq}`,
    )

    const docsAfterFirst = await call(client, 'weave_folder_docs', { path: vault })
    check(
      'weave_folder_docs 列出已摄入文档（url / title / chunk 数 / 版本）',
      docsAfterFirst.json?.initialized === true &&
        docsAfterFirst.json?.count === 1 &&
        docsAfterFirst.json?.docs?.[0]?.url === docUrl &&
        docsAfterFirst.json?.docs?.[0]?.title === 'Weave 云文档测试' &&
        docsAfterFirst.json?.docs?.[0]?.chunkCount === firstJson.chunkCount &&
        docsAfterFirst.json?.docs?.[0]?.version === 1,
      JSON.stringify(docsAfterFirst.json?.docs?.[0] ?? {}).slice(0, 120),
    )

    // --- canvas 页面：抽不到就如实说，不写空事件 -------------------------
    const canvasUrl = `${fixtureBase}/canvas`
    const canvasCall = await call(client, 'weave_ingest_url', {
      path: vault,
      url: canvasUrl,
      settleMs: 200,
    })
    check(
      'canvas 渲染页面抽不到正文时返回 empty-extract 并说明（不编造内容）',
      canvasCall.isError === true &&
        /抽不到/.test(canvasCall.raw) &&
        eventsOf(vault).length === 1,
      canvasCall.raw.replace(/\s+/g, ' ').slice(0, 110),
    )

    // --- 改内容：产生新版本 ---------------------------------------------
    mode = 'v2'
    const second = await call(client, 'weave_ingest_url', { path: vault, url: docUrl, settleMs: 300 })
    const secondJson = second.json ?? {}
    const payloadV2 = docEventsOf(vault)[1]?.payload ?? {}
    check(
      '改内容后重新摄入产生新版本（version 2、新 contentHash、新事件）',
      second.isError === false &&
        secondJson.ok === true &&
        secondJson.unchanged === false &&
        secondJson.version === 2 &&
        secondJson.contentHash !== payload.contentHash &&
        eventsOf(vault).length === 2 &&
        payloadV2.version === 2,
      `v=${secondJson.version} events=${eventsOf(vault).length} hash=${String(secondJson.contentHash).slice(0, 12)}…`,
    )
    const againV2 = await call(client, 'weave_ingest_url', { path: vault, url: docUrl, settleMs: 300 })
    check(
      '第二版重复摄入同样幂等（unchanged:true，事件数仍为 2）',
      againV2.json?.unchanged === true && eventsOf(vault).length === 2,
      `unchanged=${againV2.json?.unchanged} events=${eventsOf(vault).length}`,
    )

    // --- 挑战页：只检测，不绕过 -----------------------------------------
    mode = 'challenge'
    const challenged = await call(client, 'weave_ingest_url', { path: vault, url: docUrl, settleMs: 300 })
    check(
      '挑战页返回 needs-human（不硬抓、不绕过、不写事件）',
      challenged.isError === false &&
        challenged.json?.ok === false &&
        challenged.json?.needsHuman === true &&
        challenged.json?.reason === 'challenge' &&
        challenged.json?.challenge?.kind === 'cloudflare' &&
        eventsOf(vault).length === 2,
      `needsHuman=${challenged.json?.needsHuman} kind=${challenged.json?.challenge?.kind} events=${eventsOf(vault).length}`,
    )
    check(
      'needs-human 的答复给出可操作提示（同一窗格完成后重试）',
      /同一窗格|人工/.test(String(challenged.raw)),
      String(challenged.json?.message ?? '').slice(0, 80),
    )

    // --- 恢复第一版内容：应产生版本 3（同 url 的不同版本共处一条事件链）--
    mode = 'v1'
    const third = await call(client, 'weave_ingest_url', { path: vault, url: docUrl, settleMs: 300 })
    check(
      '内容改回第一版：同样产生新版本（v3），而不是误判 unchanged',
      third.json?.ok === true &&
        third.json?.unchanged === false &&
        third.json?.version === 3 &&
        third.json?.contentHash === payload.contentHash &&
        eventsOf(vault).length === 3,
      `v=${third.json?.version} events=${eventsOf(vault).length}`,
    )

    // --- 用户规则包：覆盖内置 + 具体度优先 -------------------------------
    fs.mkdirSync(adaptersDir, { recursive: true })
    fs.writeFileSync(
      path.join(adaptersDir, 'fixture-doc.json'),
      JSON.stringify(
        {
          id: 'fixture-doc',
          name: '本地夹具规则',
          match: [`${fixtureBase}/*`],
          settleMs: 200,
          extract: { kind: 'article', contentSelector: '#doc-main' },
        },
        null,
        2,
      ),
      'utf8',
    )
    fs.writeFileSync(
      path.join(adaptersDir, 'google-docs.json'),
      JSON.stringify(
        {
          id: 'google-docs',
          name: 'Google 文档（用户覆盖）',
          match: ['https://docs.google.com/document/*'],
          settleMs: 3000,
          extract: { kind: 'article' },
          notes: '用户目录里的同名 id 覆盖内置规则包。',
        },
        null,
        2,
      ),
      'utf8',
    )

    const userAdaptersCall = await call(client, 'weave_adapters_list', {})
    const userAdapters = userAdaptersCall.json?.adapters ?? []
    const googleEntries = userAdapters.filter((adapter) => adapter.id === 'google-docs')
    const fixtureEntry = userAdapters.find((adapter) => adapter.id === 'fixture-doc')
    check(
      '用户规则包被读到，来源标为 user',
      fixtureEntry?.source === 'user' && fixtureEntry?.match?.[0] === `${fixtureBase}/*`,
      `fixture-doc source=${fixtureEntry?.source}`,
    )
    check(
      '同名 id 用户规则包覆盖内置（google-docs 只有一条，来源 user）',
      googleEntries.length === 1 &&
        googleEntries[0]?.source === 'user' &&
        googleEntries[0]?.name === 'Google 文档（用户覆盖）' &&
        (userAdaptersCall.json?.overrides ?? []).some((item) => item.id === 'google-docs'),
      `google-docs entries=${googleEntries.length} source=${googleEntries[0]?.source}`,
    )

    const doc2Url = `${fixtureBase}/doc2`
    const specific = await call(client, 'weave_ingest_url', { path: vault, url: doc2Url, settleMs: 200 })
    check(
      '专用规则包胜过兜底：fixture 的第二个路径命中 fixture-doc（具体度优先）',
      specific.isError === false &&
        specific.json?.ok === true &&
        specific.json?.adapterId === 'fixture-doc' &&
        specific.json?.title === 'Weave 云文档测试（第二篇）',
      `adapter=${specific.json?.adapterId} title=${specific.json?.title}`,
    )

    const unknownAdapter = await call(client, 'weave_ingest_url', {
      path: vault,
      url: doc2Url,
      adapterId: 'does-not-exist',
    })
    check(
      '显式指定不存在的适配器时明确报错并列出可用 id',
      unknownAdapter.isError === true && /没有这个适配器/.test(unknownAdapter.raw),
      unknownAdapter.raw.replace(/\s+/g, ' ').slice(0, 100),
    )

    // --- 坏规则文件：报错但不拖垮整个列表 -------------------------------
    fs.writeFileSync(path.join(adaptersDir, 'broken.json'), '{ not valid json', 'utf8')
    fs.writeFileSync(
      path.join(adaptersDir, 'bad-shape.json'),
      JSON.stringify({ id: 'bad-shape', name: '坏规则', match: ['*'], extract: { kind: 'magic' } }),
      'utf8',
    )
    const withBroken = await call(client, 'weave_adapters_list', {})
    const brokenErrors = withBroken.json?.errors ?? []
    check(
      '坏规则包被单独报告（JSON 错 / extract.kind 错），其余规则照常可用',
      brokenErrors.length >= 2 &&
        brokenErrors.some((item) => /不是合法 JSON/.test(item.error)) &&
        brokenErrors.some((item) => /article/.test(item.error)) &&
        (withBroken.json?.adapters ?? []).some((adapter) => adapter.id === 'generic-article'),
      `${brokenErrors.length} 条错误: ${brokenErrors.map((item) => item.error).join(' | ').slice(0, 120)}`,
    )

    // --- 收尾：列表与事件链 ---------------------------------------------
    const finalDocs = await call(client, 'weave_folder_docs', { path: vault })
    check(
      '最终 weave_folder_docs 汇总 2 个文档（/doc 与 /doc2），版本取自最新事件',
      finalDocs.json?.count === 2 &&
        finalDocs.json?.docs?.some((doc) => doc.url === docUrl && doc.version === 3) &&
        finalDocs.json?.docs?.some((doc) => doc.url === doc2Url && doc.version === 1),
      `count=${finalDocs.json?.count} docs=${(finalDocs.json?.docs ?? []).map((doc) => `${doc.url.split('/').pop()}@v${doc.version}`).join(',')}`,
    )

    const finalChain = await call(client, 'weave_folder_verify', { path: vault })
    check(
      '最终事件链完整：4 条 doc.ingested（三次 /doc 版本 + 一次 /doc2）',
      finalChain.json?.ok === true && finalChain.json?.count === 4,
      `ok=${finalChain.json?.ok} count=${finalChain.json?.count} head=${finalChain.json?.headSeq}`,
    )
  } finally {
    client.child.stdin.end()
    await sleep(400)
    client.child.kill()
    app.kill()
    await sleep(1200)
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(sampleRoot, { recursive: true, force: true })
  }

  const passed = results.filter((item) => item.ok).length
  const failed = results.filter((item) => !item.ok)
  if (failed.length) {
    console.error('\nfailed checks:')
    for (const item of failed) console.error(`  - ${item.name}: ${item.detail}`)
  }
  console.log(`\n${passed}/${results.length} cloud adapter checks passed`)
  fs.writeFileSync(
    path.join(outDir, 'cloud-adapter-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('cloud adapter verify FAILED: ' + error.message)
  process.exit(1)
})
