// 契约生成器：contract/operations.json -> 生成物。
//
//   node tools/gen-contract.mjs            生成两个文件（写盘）
//   node tools/gen-contract.mjs --check    只校验生成物与契约一致，不写盘；不一致 exit 1
//
// 为什么要有这一层：同一个操作原来在手写的三处各说各的（actions.ts 的 ActionDef、
// mcp-tools.cjs 的工具 schema、types.ts 的 Risk 类型），漏改一处就静默漂移。
// 现在契约是唯一事实源，生成物带头部警告，CI 用 --check 卡住"改了契约没生成"。
//
// 设计约束：
//   1. 输出必须确定（同样的契约永远得到逐字节相同的文件），否则 --check 会误报。
//   2. 校验尽量靠前：宁可在这里报一句人话，也不要让应用运行到一半才发现 schema 是坏的。
//   3. 不引入任何第三方依赖：生成器本身也必须能在只装了 Node 的环境里跑。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const contractPath = path.join(weaveRoot, 'contract', 'operations.json')
const typesPath = path.join(weaveRoot, 'src', 'core', 'types.ts')
const outTs = path.join(weaveRoot, 'src', 'core', 'generated', 'operations.ts')
const outCjs = path.join(weaveRoot, 'electron', 'generated', 'mcp-tools.generated.cjs')

const HEADER_LINES = [
  '// 由 tools/gen-contract.mjs 生成，不要手改。',
  '// 源文件：contract/operations.json。改契约后运行：node tools/gen-contract.mjs',
]

const ACTION_SURFACES = ['menu', 'context', 'toolbar', 'palette']
const SURFACES = [...ACTION_SURFACES, 'mcp']
const CONTRACT_KEYS = new Set(['$comment', 'version', 'operations'])
const OPERATION_KEYS = new Set(['id', 'title', 'risk', 'keywords', 'surfaces', 'args', 'description', 'op'])
const OP_KEYS = new Set(['kind', 'domain', 'readOnly', 'needsConfirmation'])
/** verify-mcp-knowledge.mjs 断言这 5 个工具的说明里有「不依赖任何 AI 产品」。 */
const KNOWLEDGE_CORE_TOOLS = new Set([
  'weave_folder_init',
  'weave_folder_status',
  'weave_folder_record',
  'weave_folder_search',
  'weave_folder_verify',
])

const errors = []
const fail = (message) => {
  errors.push(message)
}

/** 从 types.ts 读出 Risk 联合类型，避免契约里发明一个不存在的风险等级。 */
function readRiskUnion() {
  const source = fs.readFileSync(typesPath, 'utf8')
  const match = /export type Risk =([\s\S]*?)\n\n/.exec(source)
  if (!match) {
    fail('读不到 src/core/types.ts 里的 Risk 联合类型')
    return []
  }
  return [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1])
}

function loadContract() {
  let raw
  try {
    raw = fs.readFileSync(contractPath, 'utf8')
  } catch (error) {
    console.error(`gen-contract: 读不到契约 ${contractPath}: ${error.message}`)
    process.exit(1)
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    console.error(`gen-contract: contract/operations.json 不是合法 JSON: ${error.message}`)
    process.exit(1)
  }
}

function validate(contract) {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    fail('契约顶层必须是一个对象')
    return
  }
  for (const key of Object.keys(contract)) {
    if (!CONTRACT_KEYS.has(key)) fail(`契约里有未知字段「${key}」`)
  }
  if (contract.version !== 1) fail(`契约 version 必须是 1，当前是 ${JSON.stringify(contract.version)}`)
  if (!Array.isArray(contract.operations) || contract.operations.length === 0) {
    fail('契约 operations 必须是非空数组')
    return
  }

  const riskUnion = new Set(readRiskUnion())
  const seen = new Set()
  const mcpNames = new Set()

  for (const [index, operation] of contract.operations.entries()) {
    const where = `operations[${index}]${operation && typeof operation.id === 'string' ? `（${operation.id}）` : ''}`
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      fail(`${where} 必须是对象`)
      continue
    }
    for (const key of Object.keys(operation)) {
      if (!OPERATION_KEYS.has(key)) fail(`${where} 有未知字段「${key}」`)
    }

    const { id, title, risk, args, op } = operation
    if (typeof id !== 'string' || !id.trim()) {
      fail(`${where} 缺少 id`)
      continue
    }
    if (seen.has(id)) fail(`${where} id 重复：${id}`)
    seen.add(id)

    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      fail(`${where} 缺少 op 元数据对象`)
      continue
    }
    for (const key of Object.keys(op)) {
      if (!OP_KEYS.has(key)) fail(`${where} 的 op 有未知字段「${key}」`)
    }
    if (op.kind !== 'action' && op.kind !== 'mcp') {
      fail(`${where} 的 op.kind 必须是 action 或 mcp，当前是 ${JSON.stringify(op.kind)}`)
      continue
    }

    if (op.kind === 'action') {
      if (!/^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9]+)+$/.test(id)) {
        fail(`${where} 动作 id 必须像 nav.go / file.move，当前是 ${id}`)
      }
      if (typeof op.domain !== 'undefined') fail(`${where} 动作不需要 op.domain`)
      if (typeof op.readOnly !== 'undefined') fail(`${where} 动作不需要 op.readOnly`)
      if (typeof op.needsConfirmation !== 'undefined') fail(`${where} 动作不需要 op.needsConfirmation`)
    } else {
      if (!/^weave_[a-z0-9_]+$/.test(id)) {
        fail(`${where} MCP 工具名必须以 weave_ 开头且只含小写字母/数字/下划线，当前是 ${id}`)
      }
      if (mcpNames.has(id)) fail(`${where} MCP 工具名重复：${id}`)
      mcpNames.add(id)
      if (typeof operation.description !== 'string' || !operation.description.trim()) {
        fail(`${where} MCP 工具必须有 description（调用方靠它决定要不要用）`)
      } else if (KNOWLEDGE_CORE_TOOLS.has(id) && !operation.description.includes('不依赖任何 AI 产品')) {
        // verify-mcp-knowledge 校验这 5 条措辞：知识层是文件夹自带的索引，不是某个 AI 的缓存。
        fail(`${where} 知识层核心工具的 description 必须写明「不依赖任何 AI 产品」`)
      }
      if (typeof op.domain !== 'string' || !op.domain.trim()) {
        fail(`${where} MCP 工具必须有 op.domain（files / knowledge / browser …）`)
      }
      for (const flag of ['readOnly', 'needsConfirmation']) {
        if (typeof op[flag] !== 'undefined' && typeof op[flag] !== 'boolean') {
          fail(`${where} 的 op.${flag} 必须是布尔值`)
        }
      }
    }

    if (typeof title !== 'string' || !title.trim()) fail(`${where} 缺少 title`)
    if (typeof risk !== 'string' || !riskUnion.has(risk)) {
      fail(
        `${where} 的 risk「${risk}」不在 src/core/types.ts 的 Risk 联合里（${[...riskUnion].join(' / ')}）`,
      )
    }
    if (typeof operation.keywords !== 'undefined') {
      if (!Array.isArray(operation.keywords) || operation.keywords.some((word) => typeof word !== 'string')) {
        fail(`${where} 的 keywords 必须是字符串数组`)
      }
    }

    const surfaces = operation.surfaces
    if (!Array.isArray(surfaces) || surfaces.length === 0) {
      fail(`${where} 必须声明 surfaces`)
    } else {
      for (const surface of surfaces) {
        if (!SURFACES.includes(surface)) fail(`${where} 的 surface「${surface}」不认识`)
      }
      if (op.kind === 'action') {
        const illegal = surfaces.filter((surface) => !ACTION_SURFACES.includes(surface))
        if (illegal.length) fail(`${where} 动作的 surfaces 里不能有 ${illegal.join(', ')}`)
      } else if (surfaces.length !== 1 || surfaces[0] !== 'mcp') {
        fail(`${where} MCP 工具的 surfaces 必须恰好是 ["mcp"]`)
      }
    }

    if (!args || typeof args !== 'object' || Array.isArray(args) || args.type !== 'object') {
      fail(`${where} 的 args 必须是 type: 'object' 的 JSON Schema 片段`)
    }
  }
}

/** 规范化参数 schema 里的对象键顺序？不：schema 的键顺序按契约原样保留（人读的文档）。 */
function normalizeOperation(operation) {
  const result = {
    id: operation.id,
    title: operation.title,
    risk: operation.risk,
    keywords: operation.keywords ?? [],
    surfaces: operation.surfaces,
    args: operation.args,
    op: {
      kind: operation.op.kind,
      ...(operation.op.domain === undefined ? {} : { domain: operation.op.domain }),
      ...(operation.op.readOnly === undefined ? {} : { readOnly: operation.op.readOnly }),
      ...(operation.op.needsConfirmation === undefined
        ? {}
        : { needsConfirmation: operation.op.needsConfirmation }),
    },
  }
  if (operation.op.kind === 'mcp') result.description = operation.description
  return result
}

/** 把对象序列化成 TS 字面量，缩进与文件其余部分对齐。 */
function literal(value, indent) {
  const json = JSON.stringify(value, null, 2)
  return json.split('\n').join('\n' + ' '.repeat(indent))
}

function quoteList(values, indent) {
  if (!values.length) return '[]'
  return '[\n' + values.map((value) => `${' '.repeat(indent + 2)}'${value}',`).join('\n') + `\n${' '.repeat(indent)}]`
}

function buildTs(contract) {
  const operations = contract.operations.map(normalizeOperation)
  const actions = operations.filter((operation) => operation.op.kind === 'action')
  const tools = operations.filter((operation) => operation.op.kind === 'mcp')
  const operationIds = operations.map((operation) => operation.id)
  const actionIds = actions.map((operation) => operation.id)

  const lines = []
  lines.push(...HEADER_LINES)
  lines.push('')
  lines.push("import type { Risk } from '../types'")
  lines.push('')
  lines.push('/** 动作在界面上出现的位置。 */')
  lines.push(`export type ActionSurface = ${ACTION_SURFACES.map((surface) => `'${surface}'`).join(' | ')}`)
  lines.push('')
  lines.push('/** 全部界面位置，外加 MCP（工具面不是界面，但同样是一个入口）。 */')
  lines.push("export type Surface = ActionSurface | 'mcp'")
  lines.push('')
  lines.push('/** JSON Schema 片段：契约里的参数形状，交给 MCP 工具定义与调用方使用。 */')
  lines.push('export type JsonSchema = Record<string, unknown>')
  lines.push('')
  lines.push('/** 契约里的 op 元数据：这个操作是什么入口、读还是写、是否必须先问用户。 */')
  lines.push('export interface OperationOpMeta {')
  lines.push("  kind: 'action' | 'mcp'")
  lines.push('  /** MCP 工具的业务域，例如 files / knowledge / browser。 */')
  lines.push('  domain?: string')
  lines.push('  /** 只读工具不需要用户确认；weave_policy 会把它原样告诉调用方。 */')
  lines.push('  readOnly?: boolean')
  lines.push('  /** 高风险工具必须走应用内的确认卡。 */')
  lines.push('  needsConfirmation?: boolean')
  lines.push('}')
  lines.push('')
  lines.push('export interface OperationMeta {')
  lines.push('  id: OperationId')
  lines.push('  title: string')
  lines.push('  risk: Risk')
  lines.push('  keywords?: string[]')
  lines.push('  surfaces?: Surface[]')
  lines.push('  args: JsonSchema')
  lines.push('  /** MCP 工具的说明；动作没有这一项（标题已经很短）。 */')
  lines.push('  description?: string')
  lines.push('  op: OperationOpMeta')
  lines.push('}')
  lines.push('')
  lines.push('/** 契约里出现过的全部操作 id：动作 id 与 MCP 工具名共用这一个命名空间。 */')
  lines.push('export type OperationId =')
  lines.push(operationIds.map((id) => `  | '${id}'`).join('\n'))
  lines.push('')
  lines.push('/** 动作表里的 id（可由界面/助手/MCP 的 weave_run_action 调用的那一半）。 */')
  lines.push('export type ActionId =')
  lines.push(actionIds.map((id) => `  | '${id}'`).join('\n'))
  lines.push('')
  // 这里只发动作契约：MCP 工具的描述很长，发进渲染进程只会白白撑大启动包。
  // 工具面的可执行版本在 electron/generated/mcp-tools.generated.cjs，两者同源。
  lines.push('/** 动作契约，保持契约里的声明顺序（ActionRegistry 按它注册）。 */')
  lines.push('export const ACTION_OPERATIONS: ReadonlyArray<OperationMeta & { id: ActionId }> = [')
  for (const action of actions) {
    lines.push(`  ${literal(action, 2)},`)
  }
  lines.push(']')
  lines.push('')
  lines.push('/** 全部操作 id 的常量表（含 MCP 工具名），方便不引入契约的地方做白名单校验。 */')
  lines.push(`export const OPERATION_IDS = ${quoteList(operationIds, 0)} as const`)
  lines.push('')
  lines.push('/** 动作 id 的常量表。 */')
  lines.push(`export const ACTION_IDS = ${quoteList(actionIds, 0)} as const`)
  lines.push('')
  return lines.join('\n')
}

function buildCjs(contract) {
  const tools = contract.operations
    .filter((operation) => operation.op.kind === 'mcp')
    .map((operation) => ({
      name: operation.id,
      description: operation.description,
      inputSchema: operation.args,
    }))
  const readOnly = contract.operations
    .filter((operation) => operation.op.kind === 'mcp' && operation.op.readOnly === true)
    .map((operation) => operation.id)
  const needsConfirmation = contract.operations
    .filter((operation) => operation.op.kind === 'mcp' && operation.op.needsConfirmation === true)
    .map((operation) => operation.id)

  const lines = []
  lines.push(...HEADER_LINES)
  lines.push('')
  lines.push("'use strict'")
  lines.push('')
  lines.push('/** MCP 工具定义：mcp-tools.cjs 直接 require 这一份，不再手写第二遍。 */')
  lines.push(`const TOOLS = ${literal(tools, 0)}`)
  lines.push('')
  lines.push('/** 不需要用户确认的只读工具（weave_policy 原样告诉调用方）。 */')
  lines.push(`const READ_ONLY_TOOLS = ${literal(readOnly, 0)}`)
  lines.push('')
  lines.push('/** 必须走应用内确认卡的工具。 */')
  lines.push(`const CONFIRMATION_TOOLS = ${literal(needsConfirmation, 0)}`)
  lines.push('')
  lines.push('const TOOL_NAMES = TOOLS.map((tool) => tool.name)')
  lines.push('')
  lines.push('module.exports = {')
  lines.push('  CONTRACT_VERSION: 1,')
  lines.push('  TOOLS,')
  lines.push('  TOOL_NAMES,')
  lines.push('  READ_ONLY_TOOLS,')
  lines.push('  CONFIRMATION_TOOLS,')
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

function main() {
  const check = process.argv.includes('--check')
  const contract = loadContract()
  validate(contract)
  if (errors.length) {
    console.error(`gen-contract: 契约不合法（${errors.length} 处）：`)
    for (const error of errors) console.error(`  - ${error}`)
    process.exit(1)
  }

  const expected = new Map([
    [outTs, buildTs(contract)],
    [outCjs, buildCjs(contract)],
  ])
  const actions = contract.operations.filter((operation) => operation.op.kind === 'action').length
  const tools = contract.operations.length - actions

  if (check) {
    const stale = []
    for (const [file, content] of expected) {
      let actual = null
      try {
        actual = fs.readFileSync(file, 'utf8')
      } catch {
        stale.push(`${path.relative(weaveRoot, file)}（文件不存在）`)
        continue
      }
      if (actual !== content) stale.push(path.relative(weaveRoot, file))
    }
    if (stale.length) {
      console.error('gen-contract --check: 生成物与 contract/operations.json 不一致：')
      for (const file of stale) console.error(`  - ${file}`)
      console.error('运行 node tools/gen-contract.mjs 重新生成，并把生成物一起提交。')
      process.exit(1)
    }
    console.log(`gen-contract --check: 生成物与契约一致（${actions} 个动作 / ${tools} 个 MCP 工具）`)
    return
  }

  for (const [file, content] of expected) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, 'utf8')
    console.log(`wrote ${path.relative(weaveRoot, file)}`)
  }
  console.log(`gen-contract: ${actions} 个动作 / ${tools} 个 MCP 工具`)
}

main()
