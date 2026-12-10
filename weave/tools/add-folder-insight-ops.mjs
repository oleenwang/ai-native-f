// 往契约里加三个文件夹洞察工具。
//
// 契约是单一事实源（contract/operations.json），生成器会据此产出
// MCP 工具表和 TS 类型。所以这里只改契约，不手写工具表。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const contractPath = path.join(weaveRoot, 'contract', 'operations.json')

const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'))
const ops = Array.isArray(contract) ? contract : (contract.operations ?? contract.ops)
const container = Array.isArray(contract) ? null : contract

const NEW = [
  {
    id: 'weave_folder_profile',
    title: '看一个文件夹的整体画像',
    risk: 'read',
    keywords: ['folder', 'profile', 'overview', '画像', '概览'],
    surfaces: ['mcp'],
    args: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件夹的绝对路径' },
        maxDepth: { type: 'number', description: '遍历的最大层级，默认 4' },
        maxEntries: { type: 'number', description: '最多遍历多少个条目，默认 20000' },
        includeHidden: { type: 'boolean', description: '是否包含以点开头的隐藏文件与目录，默认 false' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    description:
      '读一个文件夹的整体画像：文件数、目录数、总体积、文件类型分布、体积最大的几个文件、扩展名集中度、30 天内改动比例、重复组数与浪费的空间，以及目录最大深度。目的是让 AI 一眼看清"这个文件夹里有什么、多大、多乱"，不用自己逐项统计。不修改任何文件。',
    op: { kind: 'mcp', domain: 'folder', readOnly: true, needsConfirmation: false },
  },
  {
    id: 'weave_folder_duplicates',
    title: '找出一个文件夹里的重复文件',
    risk: 'read',
    keywords: ['folder', 'duplicate', 'duplicates', '重复', '去重'],
    surfaces: ['mcp'],
    args: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件夹的绝对路径' },
        maxDepth: { type: 'number', description: '遍历的最大层级，默认 4' },
        maxEntries: { type: 'number', description: '最多遍历多少个条目，默认 20000' },
        includeHidden: { type: 'boolean', description: '是否包含隐藏文件与目录，默认 false' },
        limit: { type: 'number', description: '最多返回多少组重复，默认 50' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    description:
      '按内容哈希找重复文件：先按文件大小分桶，只对同大小的算 SHA-256，所以大目录也很快。返回每组的路径、份数、可释放空间，按浪费空间降序。删除哪一份必须让用户决定 —— 这个工具只报告，不动文件。',
    op: { kind: 'mcp', domain: 'folder', readOnly: true, needsConfirmation: false },
  },
  {
    id: 'weave_folder_suggest',
    title: '给一个文件夹的整理建议',
    risk: 'read',
    keywords: ['folder', 'suggest', 'organize', '建议', '整理'],
    surfaces: ['mcp'],
    args: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件夹的绝对路径' },
        maxDepth: { type: 'number', description: '遍历的最大层级，默认 4' },
        maxEntries: { type: 'number', description: '最多遍历多少个条目，默认 20000' },
        includeHidden: { type: 'boolean', description: '是否包含隐藏文件与目录，默认 false' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    description:
      '基于文件夹画像给出整理建议：重复文件、临时文件堆积、目录过深、长期未动的归档候选、体积过大需要拆分。每条建议都带依据（哪几个数字得出的）和可逆性说明，并附上完整画像。**只给方案，不动手** —— 真要整理请走动作表，让用户在确认卡里批准。',
    op: { kind: 'mcp', domain: 'folder', readOnly: true, needsConfirmation: false },
  },
]

const existing = new Set(ops.map((op) => op.id))
const added = []
for (const op of NEW) {
  if (existing.has(op.id)) continue
  ops.push(op)
  added.push(op.id)
}

if (container) {
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8')
} else {
  fs.writeFileSync(contractPath, `${JSON.stringify(ops, null, 2)}\n`, 'utf8')
}

console.log(added.length ? `已加入契约：${added.join(', ')}` : '契约里已经有这三个工具，跳过')
console.log(`契约操作总数：${ops.length}`)
