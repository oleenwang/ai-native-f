// 知识层 MCP 验收：一个真实的 MCP 客户端，经 stdio 服务器，驱动应用里的 5 个
// weave_folder_* 工具。
//
// 为什么不能像 verify-folder-core.mjs 那样只 require 模块：那条链路只证明"函数
// 能跑"，不证明"任何 MCP 客户端都能用"。这里走完整链路——
//
//   this client -> weave-mcp.cjs (stdio) -> loopback bridge -> the running app
//               -> mcp-tools.cjs -> folder-core.cjs / events-log.cjs
//
// 启动与 MCP 客户端写法照抄 tools/verify-mcp.mjs（既有基线），只替换被测内容：
// 临时目录从零建库、写 3 条事件、篡改一条、再查 status/search/verify 的反应。
//
//   node tools/verify-mcp-knowledge.mjs
//
// 退出码即结论：全过 0，有失败 1。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { removeDirWithRetry } from './test-utils.mjs'
import { userDataPath } from './suite-env.mjs'

const require = createRequire(import.meta.url)
// 只借用常量，不调用它的写入逻辑：脚本自己绝不碰知识层的实现，避免"用被检查的
// 代码检查自己"。
const eventsLog = require('../electron/events-log.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const mcpEntry = path.join(weaveRoot, 'weave-mcp.cjs')
// userData 放系统临时目录：不进仓库、不会让 git status 变脏，也就不会挡住推送。
const userData = userDataPath(os.tmpdir(), 'weave-mcp-knowledge-userdata')
const outDir = path.join(weaveRoot, 'shots')

const ZERO_HASH = '0'.repeat(64)
const FOLDER_TOOLS = [
  'weave_folder_init',
  'weave_folder_status',
  'weave_folder_record',
  'weave_folder_search',
  'weave_folder_verify',
]

fs.mkdirSync(outDir, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

/** Launch the app and wait for its MCP bridge to announce itself. */
function startApp() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_NO_ATTACH_CONSOLE

    const child = spawn(electronExe, [mainEntry], { cwd: weaveRoot, env, stdio: ['ignore', 'pipe', 'pipe'] })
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

/** Minimal MCP client over stdio. */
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

/** Call one tool and decode the JSON answer the Weave tools always return. */
async function call(client, name, args) {
  const result = await client.request('tools/call', { name, arguments: args })
  const raw = result?.content?.[0]?.text ?? ''
  let json = null
  try {
    json = JSON.parse(raw)
  } catch {
    /* not every answer is JSON (errors are plain text) */
  }
  return { result, raw, json, isError: result?.isError === true }
}

/** 篡改第 index 行（0-based）的 payload，但保持整行仍是合法 JSON。
 *  直接改 payload 而不改 payloadHash，正是"历史被人改过"最典型的样子。 */
function tamperPayload(folder, index, patch) {
  const file = eventsLog.eventsPath(folder)
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim())
  const event = JSON.parse(lines[index])
  event.payload = { ...event.payload, ...patch }
  lines[index] = JSON.stringify(event)
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)

  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  // 样本目录放系统临时目录（位于 home 之下，因此落在 fs-service 的允许根里）。
  const sampleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-mcp-knowledge-'))
  const vault = path.join(sampleRoot, 'vault')
  const fresh = path.join(sampleRoot, 'fresh')
  const autoInit = path.join(sampleRoot, 'auto-init')
  for (const dir of [vault, fresh, autoInit]) fs.mkdirSync(dir, { recursive: true })

  console.log(`sample folder: ${vault}`)
  console.log('launching Weave…')
  const app = await startApp()
  const client = startMcpClient()

  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'weave-mcp-knowledge-selftest', version: '0.1.0' },
    })
    check('MCP initialize succeeds', Boolean(init.protocolVersion), init.protocolVersion)
    client.notify('notifications/initialized', {})

    // --- 工具面 ----------------------------------------------------------
    const list = await client.request('tools/list', {})
    const tools = list.tools ?? []
    const names = tools.map((t) => t.name)
    const missing = FOLDER_TOOLS.filter((name) => !names.includes(name))
    check(
      'tools/list 广告了 5 个 weave_folder_* 工具',
      missing.length === 0,
      missing.length ? `缺 ${missing.join(', ')}` : FOLDER_TOOLS.join(', '),
    )
    check(
      '工具名全局不重复',
      new Set(names).size === names.length,
      `${new Set(names).size}/${names.length} 唯一`,
    )

    const folderTools = tools.filter((t) => FOLDER_TOOLS.includes(t.name))
    const described = folderTools.filter(
      (t) =>
        /[\u4e00-\u9fa5]/.test(t.description ?? '') && String(t.description).includes('不依赖任何 AI 产品'),
    )
    check(
      '工具描述是中文且强调「文件夹自带索引，不依赖任何 AI 产品」',
      described.length === FOLDER_TOOLS.length,
      `${described.length}/${FOLDER_TOOLS.length} 条符合`,
    )
    check(
      '知识库工具仍是厂商中立的 weave_ 前缀',
      folderTools.every((t) => t.name.startsWith('weave_')),
      FOLDER_TOOLS.join(','),
    )

    // --- init ------------------------------------------------------------
    const initCall = await call(client, 'weave_folder_init', { path: vault })
    check(
      'weave_folder_init 建库并返回 schemaVersion/headSeq',
      initCall.json?.ok === true &&
        initCall.json?.schemaVersion === 1 &&
        initCall.json?.headSeq === 0 &&
        initCall.json?.created === true,
      `created=${initCall.json?.created} schema=${initCall.json?.schemaVersion} head=${initCall.json?.headSeq}`,
    )

    const metaDir = path.join(vault, eventsLog.FOLDER_DIR)
    const members = ['events.log', 'schema_version', 'identity.pub', 'projection.json']
    const absent = members.filter((name) => !fs.existsSync(path.join(metaDir, name)))
    check(
      '知识库落在文件夹自带的 .folder/ 里（四个成员齐全）',
      absent.length === 0,
      absent.length ? `缺 ${absent.join(', ')}` : members.join(' / '),
    )

    // --- status：空库 -----------------------------------------------------
    const emptyStatus = await call(client, 'weave_folder_status', { path: vault })
    check(
      'status 报告空库：initialized / headSeq 0 / Merkle 根为 64 个 0',
      emptyStatus.json?.initialized === true &&
        emptyStatus.json?.headSeq === 0 &&
        emptyStatus.json?.merkleRoot === ZERO_HASH &&
        emptyStatus.json?.counts?.total === 0,
      `head=${emptyStatus.json?.headSeq} total=${emptyStatus.json?.counts?.total}`,
    )

    // --- record ×3 --------------------------------------------------------
    const r1 = await call(client, 'weave_folder_record', {
      path: vault,
      type: 'file.created',
      payload: { path: 'notes/alpha.md', size: 120 },
    })
    const r2 = await call(client, 'weave_folder_record', {
      path: vault,
      type: 'file.created',
      payload: { path: 'notes/beta.md', size: 240 },
    })
    const r3 = await call(client, 'weave_folder_record', {
      path: vault,
      type: 'file.updated',
      payload: { path: 'notes/alpha.md', size: 180 },
    })
    check(
      'record ×3 返回连续 seq 1/2/3',
      [r1.json?.event?.seq, r2.json?.event?.seq, r3.json?.event?.seq].join(',') === '1,2,3',
      [r1.json?.event?.seq, r2.json?.event?.seq, r3.json?.event?.seq].join(','),
    )
    check(
      '每条记录带 payloadHash 与 prevHash（首条 prevHash 为 64 个 0）',
      /^[0-9a-f]{64}$/.test(String(r1.json?.event?.payloadHash)) &&
        r1.json?.event?.prevHash === ZERO_HASH &&
        /^[0-9a-f]{64}$/.test(String(r3.json?.event?.prevHash)),
      `seq1 prev=${String(r1.json?.event?.prevHash).slice(0, 12)}… seq3 prev=${String(r3.json?.event?.prevHash).slice(0, 12)}…`,
    )

    // --- verify：完整链 ---------------------------------------------------
    const goodVerify = await call(client, 'weave_folder_verify', { path: vault })
    check(
      'verify 通过：count 3 / headSeq 3 / Merkle 根为 64 hex',
      goodVerify.json?.ok === true &&
        goodVerify.json?.count === 3 &&
        goodVerify.json?.headSeq === 3 &&
        /^[0-9a-f]{64}$/.test(String(goodVerify.json?.merkleRoot)),
      `count=${goodVerify.json?.count} head=${goodVerify.json?.headSeq} root=${String(goodVerify.json?.merkleRoot).slice(0, 12)}…`,
    )

    // --- status：有数据 ---------------------------------------------------
    const statusCall = await call(client, 'weave_folder_status', { path: vault })
    check(
      'status 现场重算：headSeq 3 / created 2 / updated 1 / live 2',
      statusCall.json?.initialized === true &&
        statusCall.json?.headSeq === 3 &&
        statusCall.json?.counts?.total === 3 &&
        statusCall.json?.counts?.created === 2 &&
        statusCall.json?.counts?.updated === 1 &&
        statusCall.json?.counts?.live === 2,
      `head=${statusCall.json?.headSeq} counts=${JSON.stringify(statusCall.json?.counts)}`,
    )

    // --- search -----------------------------------------------------------
    const found = await call(client, 'weave_folder_search', { path: vault, query: 'alpha' })
    check(
      'search 能查到已记录的文件',
      found.json?.count === 1 && found.json?.results?.[0]?.path === 'notes/alpha.md',
      `count=${found.json?.count} path=${found.json?.results?.[0]?.path}`,
    )

    const upper = await call(client, 'weave_folder_search', { path: vault, query: 'ALPHA' })
    check('search 大小写不敏感', upper.json?.count === 1, `count=${upper.json?.count}`)

    // 记一条删除，验证 tombstone：默认过滤，includeDeleted 才看得到。
    const deleted = await call(client, 'weave_folder_record', {
      path: vault,
      type: 'file.deleted',
      payload: { path: 'notes/beta.md' },
    })
    const afterDelete = await call(client, 'weave_folder_search', { path: vault, query: 'beta' })
    const withDeleted = await call(client, 'weave_folder_search', {
      path: vault,
      query: 'beta',
      includeDeleted: true,
    })
    check(
      '删除是 tombstone：默认搜不到，includeDeleted:true 能看到',
      deleted.json?.event?.seq === 4 &&
        afterDelete.json?.count === 0 &&
        withDeleted.json?.count === 1 &&
        withDeleted.json?.results?.[0]?.deleted === true,
      `default=${afterDelete.json?.count} includeDeleted=${withDeleted.json?.count} seq=${deleted.json?.event?.seq}`,
    )

    const verifyAfterDelete = await call(client, 'weave_folder_verify', { path: vault })
    check(
      '删除后链仍完整（count 4）',
      verifyAfterDelete.json?.ok === true && verifyAfterDelete.json?.count === 4,
      `count=${verifyAfterDelete.json?.count}`,
    )

    // --- 篡改 -------------------------------------------------------------
    tamperPayload(vault, 1, { size: 999999 })

    const tamperedVerify = await call(client, 'weave_folder_verify', { path: vault })
    check(
      '篡改后 verify 报 brokenAt=2 / reason=payloadHash',
      tamperedVerify.json?.ok === false &&
        tamperedVerify.json?.brokenAt === 2 &&
        tamperedVerify.json?.reason === 'payloadHash',
      `ok=${tamperedVerify.json?.ok} brokenAt=${tamperedVerify.json?.brokenAt} reason=${tamperedVerify.json?.reason}`,
    )

    const tamperedStatus = await call(client, 'weave_folder_status', { path: vault })
    check(
      '篡改后 status 明确回答"断在 seq 2"，而不是抛笼统错误',
      tamperedStatus.isError === false &&
        tamperedStatus.json?.initialized === true &&
        tamperedStatus.json?.ok === false &&
        tamperedStatus.json?.brokenAt === 2,
      `ok=${tamperedStatus.json?.ok} brokenAt=${tamperedStatus.json?.brokenAt}`,
    )

    // 投影缓存按 headSeq 判定，而改 payload 不改 seq，所以缓存仍会被复用。这不算
    // "洗白"：投影只可能由一次 verify 通过的重建写出，所以缓存内容来自上一次可信
    // 的链；坏日志永远进不了投影。真正的守门在"下一次必须重建"时——追加一条事件
    // 让日志头前进，重建就必须先 verify，此时应当拒绝。
    const cachedSearch = await call(client, 'weave_folder_search', { path: vault, query: 'alpha' })
    check(
      '篡改后 search 只返回上次已验证的投影（不会用坏链重建）',
      cachedSearch.isError === false && cachedSearch.json?.count === 1,
      `count=${cachedSearch.json?.count}`,
    )

    const appendedAfterTamper = await call(client, 'weave_folder_record', {
      path: vault,
      type: 'file.created',
      payload: { path: 'notes/gamma.md' },
    })
    const forcedRebuild = await call(client, 'weave_folder_search', { path: vault, query: 'gamma' })
    check(
      '篡改后日志头前进迫使重建投影时，search 按链拒绝出结果（不洗白）',
      appendedAfterTamper.json?.event?.seq === 5 &&
        forcedRebuild.isError === true &&
        /seq 2/.test(forcedRebuild.raw),
      `seq=${appendedAfterTamper.json?.event?.seq} isError=${forcedRebuild.isError} ${forcedRebuild.raw
        .replace(/\s+/g, ' ')
        .slice(0, 120)}`,
    )

    // --- 未初始化目录：要提示，不抛错 ------------------------------------
    const freshStatus = await call(client, 'weave_folder_status', { path: fresh })
    check(
      '未建库的目录 status 返回 initialized:false 和提示（不是错误）',
      freshStatus.isError === false &&
        freshStatus.json?.initialized === false &&
        String(freshStatus.json?.message).includes('weave_folder_init'),
      freshStatus.raw.replace(/\s+/g, ' ').slice(0, 100),
    )

    const freshSearch = await call(client, 'weave_folder_search', { path: fresh, query: 'alpha' })
    check(
      '未建库的目录 search 返回空结果和提示（不是错误）',
      freshSearch.isError === false &&
        freshSearch.json?.initialized === false &&
        freshSearch.json?.count === 0 &&
        Array.isArray(freshSearch.json?.results),
      freshSearch.raw.replace(/\s+/g, ' ').slice(0, 100),
    )

    const freshVerify = await call(client, 'weave_folder_verify', { path: fresh })
    check(
      '未建库的目录 verify 返回 initialized:false 且无断裂点',
      freshVerify.json?.initialized === false &&
        freshVerify.json?.ok === true &&
        freshVerify.json?.brokenAt === undefined,
      `ok=${freshVerify.json?.ok} brokenAt=${freshVerify.json?.brokenAt}`,
    )

    // --- allowlist：外部客户端不能借知识层越界写盘 ------------------------
    const relative = await call(client, 'weave_folder_status', { path: 'relative/vault' })
    check(
      '相对路径被拒（写入位置必须可复现）',
      relative.isError === true && /绝对路径/.test(relative.raw),
      relative.raw.replace(/\s+/g, ' ').slice(0, 80),
    )

    const outside = await call(client, 'weave_folder_init', { path: '\\\\weave-test\\share\\vault' })
    check(
      '不在允许根内的路径被 fs-service allowlist 拒绝',
      outside.isError === true && /允许浏览/.test(outside.raw),
      outside.raw.replace(/\s+/g, ' ').slice(0, 80),
    )

    const noType = await call(client, 'weave_folder_record', { path: vault, type: '  ' })
    check(
      'record 缺事件类型被拒',
      noType.isError === true && /事件类型/.test(noType.raw),
      noType.raw.replace(/\s+/g, ' ').slice(0, 80),
    )

    // --- record 对未建库目录自动建库 --------------------------------------
    const autoRecord = await call(client, 'weave_folder_record', {
      path: autoInit,
      type: 'file.created',
      payload: { path: 'auto.md' },
    })
    const autoStatus = await call(client, 'weave_folder_status', { path: autoInit })
    check(
      'record 到未建库目录会自动建库（seq 1）',
      autoRecord.json?.ok === true &&
        autoRecord.json?.event?.seq === 1 &&
        autoStatus.json?.initialized === true &&
        autoStatus.json?.headSeq === 1,
      `seq=${autoRecord.json?.event?.seq} initialized=${autoStatus.json?.initialized}`,
    )
  } finally {
    client.child.stdin.end()
    await new Promise((resolve) => setTimeout(resolve, 400))
    client.child.kill()
    app.kill()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    fs.rmSync(sampleRoot, { recursive: true, force: true })
  }

  const passed = results.filter((r) => r.ok).length
  const failed = results.filter((r) => !r.ok)
  if (failed.length) {
    console.error('\nfailed checks:')
    for (const item of failed) console.error(`  - ${item.name}: ${item.detail}`)
  }
  console.log(`\n${passed}/${results.length} knowledge MCP checks passed`)
  fs.writeFileSync(
    path.join(outDir, 'mcp-knowledge-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('knowledge MCP verify FAILED: ' + error.message)
  process.exit(1)
})
