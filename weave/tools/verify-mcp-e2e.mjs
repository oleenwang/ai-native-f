// AI 接入的端到端验收：**真的用 MCP 协议连上去，真的调用工具**。
//
// 为什么单独一份：之前的套件测的是"IPC 通道注册了""按钮能点"，但没有一项
// 证明**外部 AI 客户端能通过 MCP 驱动 Weave**。而这是这个产品的核心卖点。
//
// 这条链路有五个环节，任何一环断了 AI 就用不了：
//   1. 应用启动后写 mcp.json（桥接端口 + token）
//   2. weave-mcp.cjs 找到并读到 mcp.json
//   3. MCP 握手（initialize / tools/list）
//   4. 工具调用经 loopback POST 转给主进程
//   5. 主进程真的执行并把结果回给调用方
//
// 这里全程走**真实的 stdio JSON-RPC**，不 mock 任何一环。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { createChecker, launchWeave, WEAVE_ROOT } from './electron-fixture.mjs'

const { check, finish } = createChecker()

const sandbox = fs.mkdtempSync(path.join(WEAVE_ROOT, 'shots', '.mcp-e2e-'))
const userData = path.join(sandbox, 'userdata')
const workDir = path.join(sandbox, 'work')
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(workDir, { recursive: true })
fs.writeFileSync(path.join(workDir, 'a.txt'), 'hello weave\n')
fs.writeFileSync(path.join(workDir, 'b.md'), '# 标题\n\n正文\n')
fs.mkdirSync(path.join(workDir, 'sub'), { recursive: true })
fs.writeFileSync(path.join(workDir, 'sub', 'deep.txt'), 'deep\n')

const nodeExe = process.execPath
const mcpScript = path.join(WEAVE_ROOT, 'weave-mcp.cjs')

/** 极简 MCP stdio 客户端：发 JSON-RPC，收响应。 */
function createMcpClient({ command, args, env }) {
  const child = spawn(command, args, { cwd: WEAVE_ROOT, stdio: ['pipe', 'pipe', 'pipe'], env })
  const pending = new Map()
  let nextId = 1
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    if (message.id === undefined) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(`${message.error.code}: ${message.error.message}`))
    else entry.resolve(message.result)
  })
  const stderr = []
  readline.createInterface({ input: child.stderr }).on('line', (line) => stderr.push(line))

  const request = (method, params, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        pending.delete(id)
        reject(error)
      }
      setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        reject(new Error(`MCP 请求超时：${method}（stderr: ${stderr.slice(-3).join(' | ')}）`))
      }, timeoutMs)
    })

  const notify = (method, params) => {
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    } catch {
      /* 已关闭 */
    }
  }

  return {
    request,
    notify,
    stderr,
    async close() {
      try {
        child.stdin.end()
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    },
  }
}

let session = null
let client = null

try {
  // ---- 1. 起应用，等它写出 mcp.json ----
  session = await launchWeave({ userData, prepareDirs: [workDir] })
  const bridgeFile = path.join(userData, 'mcp.json')

  let descriptor = null
  for (let attempt = 0; attempt < 60 && !descriptor; attempt += 1) {
    if (fs.existsSync(bridgeFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(bridgeFile, 'utf8'))
        if (parsed?.port && parsed?.token) descriptor = parsed
      } catch {
        /* 还没写完 */
      }
    }
    if (!descriptor) await session.win.waitForTimeout(250)
  }
  check('MCP：应用启动后写出 mcp.json（桥接端口 + token）', Boolean(descriptor), descriptor ? `port=${descriptor.port}` : '没有 mcp.json')

  // ---- 2. 起 MCP 服务端（真 stdio），确认它能找到桥 ----
  if (descriptor) {
    client = createMcpClient({
      command: nodeExe,
      args: [mcpScript],
      env: (() => {
        const env = { ...process.env, WEAVE_USERDATA: userData, ELECTRON_RUN_AS_NODE: '1' }
        return env
      })(),
    })

    // ---- 3. MCP 握手 ----
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'weave-self-test', version: '1.0.0' },
    }).catch((error) => ({ error: String(error.message) }))
    check(
      'MCP：initialize 成功并报告服务端名称',
      Boolean(init?.serverInfo?.name),
      init?.error ?? `${init?.serverInfo?.name} ${init?.serverInfo?.version ?? ''}`,
    )
    check('MCP：声明了 tools 能力', Boolean(init?.capabilities?.tools), JSON.stringify(init?.capabilities ?? {}))

    client.notify('notifications/initialized', {})

    // ---- 4. tools/list：工具必须真实存在且带 schema ----
    const listed = await client.request('tools/list', {}).catch((error) => ({ error: String(error.message) }))
    const tools = listed?.tools ?? []
    check('MCP：tools/list 返回工具表', tools.length > 0, `${tools.length} 个工具`)
    const toolNames = tools.map((tool) => tool.name)
    const required = ['weave_get_context', 'weave_list_dir', 'weave_read_file', 'weave_run_action', 'weave_policy']
    const missing = required.filter((name) => !toolNames.includes(name))
    check('MCP：核心工具都在', missing.length === 0, missing.length ? `缺 ${missing.join(',')}` : toolNames.length + ' 个')
    check(
      'MCP：每个工具都有 description 与 inputSchema（AI 才能正确调用）',
      tools.every((tool) => typeof tool.description === 'string' && tool.description.length > 4 && tool.inputSchema),
    )

    // ---- 5. 真的调用工具：读目录、读文件 ----
    const listResult = await client
      .request('tools/call', { name: 'weave_list_dir', arguments: { path: workDir } })
      .catch((error) => ({ error: String(error.message) }))
    const listText = listResult?.content?.[0]?.text ?? ''
    check(
      'MCP：weave_list_dir 真的列出磁盘内容',
      listText.includes('a.txt') && listText.includes('sub'),
      listText.replace(/\s+/g, ' ').slice(0, 70),
    )

    const readResult = await client
      .request('tools/call', { name: 'weave_read_file', arguments: { path: path.join(workDir, 'a.txt') } })
      .catch((error) => ({ error: String(error.message) }))
    const readText = readResult?.content?.[0]?.text ?? ''
    check('MCP：weave_read_file 真的读到文件内容', readText.includes('hello weave'), readText.slice(0, 40))

    // ---- 6. 失败路径：AI 传坏参数时必须拿到可读错误，而不是崩 ----
    const badResult = await client
      .request('tools/call', { name: 'weave_read_file', arguments: { path: path.join(workDir, 'no-such.txt') } })
      .catch((error) => ({ error: String(error.message) }))
    const badText = badResult?.content?.[0]?.text ?? ''
    check(
      'MCP：读不存在的文件返回可读错误（AI 能自己纠正）',
      /不存在|ENOENT|读不到/.test(badText) || badResult?.isError === true,
      badText.slice(0, 50) || JSON.stringify(badResult).slice(0, 50),
    )

    // ---- 7. 越界路径必须被拒（AI 不能借 MCP 读允许范围外的东西）----
    const outsideResult = await client
      .request('tools/call', { name: 'weave_list_dir', arguments: { path: '//server/share/x' } })
      .catch((error) => ({ error: String(error.message) }))
    const outsideText = outsideResult?.content?.[0]?.text ?? ''
    check(
      'MCP：越界路径被拒绝并说明原因',
      /允许浏览|无法|拒绝|denied/.test(outsideText) || outsideResult?.isError === true,
      outsideText.slice(0, 50) || JSON.stringify(outsideResult).slice(0, 50),
    )

    // ---- 8. 动作表：AI 通过同一张动作表驱动界面 ----
    const actionResult = await client
      .request('tools/call', {
        name: 'weave_run_action',
        arguments: { action: 'file.open', args: { path: path.join(workDir, 'b.md') } },
      })
      .catch((error) => ({ error: String(error.message) }))
    const actionText = actionResult?.content?.[0]?.text ?? ''
    check(
      'MCP：weave_run_action 能执行动作表里的动作',
      actionResult?.isError !== true,
      actionText.replace(/\s+/g, ' ').slice(0, 60),
    )

    // 动作真的改变了界面状态（这是"AI 能操作 Weave"的实证）
    await session.win.waitForTimeout(800)
    const uiAfterAction = await session.win.evaluate(() => ({
      address: document.querySelector('.location__input')?.value ?? '',
      selected: document.querySelectorAll('.filerow--selected').length,
    }))
    // 打开一个文件 = 切到它所在目录 + 选中它（不是把文件路径塞进地址栏）
    check(
      'MCP：执行动作后界面真的变了（AI 驱动了 UI）',
      uiAfterAction.address === workDir && uiAfterAction.selected >= 1,
      JSON.stringify(uiAfterAction),
    )

    // ---- 9. 策略自述：AI 能问"你能做什么" ----
    const policyResult = await client
      .request('tools/call', { name: 'weave_policy', arguments: {} })
      .catch((error) => ({ error: String(error.message) }))
    const policyText = policyResult?.content?.[0]?.text ?? ''
    check('MCP：weave_policy 说明授权范围', policyText.length > 20, policyText.replace(/\s+/g, ' ').slice(0, 60))

    /* ---- 10. 文件夹洞察工具：AI 能"看懂"一个文件夹 ---- */
    {
      const insightDir = path.join(sandbox, 'insight')
      fs.mkdirSync(insightDir, { recursive: true })
      fs.writeFileSync(path.join(insightDir, 'a.txt'), 'same content')
      fs.writeFileSync(path.join(insightDir, 'b.txt'), 'same content')
      fs.writeFileSync(path.join(insightDir, 'photo.png'), 'x')
      fs.mkdirSync(path.join(insightDir, 'sub'), { recursive: true })
      fs.writeFileSync(path.join(insightDir, 'sub', 'deep.md'), '# x')

      const profileResult = await client
        .request('tools/call', { name: 'weave_folder_profile', arguments: { path: insightDir } })
        .catch((error) => ({ error: String(error.message) }))
      const profile = JSON.parse(profileResult?.content?.[0]?.text ?? '{}')
      check(
        'MCP：weave_folder_profile 给出画像（文件数 / 目录数 / 类型分布）',
        profile.fileCount === 4 && profile.dirCount === 1 && profile.byKind?.text === 2,
        `${profile.fileCount} 文件 / ${profile.dirCount} 目录 / ${JSON.stringify(profile.byKind)}`,
      )
      check(
        'MCP：画像里带重复组数与浪费空间',
        profile.duplicateGroups === 1 && profile.wastedBytes > 0,
        `${profile.duplicateGroups} 组 / ${profile.wastedBytes} 字节`,
      )

      const dupeResult = await client
        .request('tools/call', { name: 'weave_folder_duplicates', arguments: { path: insightDir } })
        .catch((error) => ({ error: String(error.message) }))
      const dupes = JSON.parse(dupeResult?.content?.[0]?.text ?? '{}')
      check(
        'MCP：weave_folder_duplicates 找到内容相同的文件',
        dupes.groupCount === 1 && dupes.groups?.[0]?.paths?.length === 2,
        `${dupes.groupCount} 组`,
      )

      const suggestResult = await client
        .request('tools/call', { name: 'weave_folder_suggest', arguments: { path: insightDir } })
        .catch((error) => ({ error: String(error.message) }))
      const suggestion = JSON.parse(suggestResult?.content?.[0]?.text ?? '{}')
      check(
        'MCP：weave_folder_suggest 给出带依据的整理建议',
        suggestion.suggestionCount >= 1 && Boolean(suggestion.suggestions?.[0]?.evidence),
        JSON.stringify(suggestion.suggestions?.map((item) => item.id)),
      )
      check(
        'MCP：整理建议明确说明"只给方案，不动手"',
        /只是建议|不动手|确认/.test(String(suggestion.note ?? '')),
        String(suggestion.note).slice(0, 40),
      )

      // 三个洞察工具必须是 read-only：AI 不能绕过确认卡
      const policyResult = await client
        .request('tools/call', { name: 'weave_policy', arguments: {} })
        .catch((error) => ({ error: String(error.message) }))
      const policyText = policyResult?.content?.[0]?.text ?? ''
      const policy = JSON.parse(policyText)
      for (const name of ['weave_folder_profile', 'weave_folder_duplicates', 'weave_folder_suggest']) {
        check(
          `MCP：${name} 是只读工具（不进确认名单）`,
          policy.readOnlyTools?.includes(name) && !policy.toolsNeedingConfirmation?.includes(name),
        )
      }
    }
    check('MCP：服务端没有输出到 stderr 的错误', client.stderr.filter((line) => /error|Error/.test(line)).length === 0, client.stderr.slice(0, 2).join(' | '))
  }
} catch (error) {
  check('MCP 端到端验收跑通（没有中途抛异常）', false, String(error?.message ?? error))
} finally {
  if (client) await client.close()
  if (session) await session.close()
}

finish('mcp e2e checks')
