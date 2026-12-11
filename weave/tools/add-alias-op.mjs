// 往契约里加 file.alias 动作。
//
// 别名是**显示层**的操作：只改本地映射，不碰磁盘，所以风险等级比"移动"低。
// 但它会改变用户看到的东西，所以仍标成 "write" 而不是 "read"。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const contractPath = path.join(weaveRoot, 'contract', 'operations.json')

const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'))
const ops = Array.isArray(contract) ? contract : (contract.operations ?? contract.ops)

const OP = {
  id: 'file.alias',
  title: '给文件起别名',
  risk: 'organize',
  keywords: ['alias', '别名', '起名'],
  surfaces: ['context', 'palette'],
  args: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要起别名的项的绝对路径' },
      alias: { type: 'string', description: '别名（更好记的名字）' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  description:
    '给文件或文件夹起一个更好记的别名，原名与真实路径都不变。复制路径、拖拽、打开、删除用的仍然是真实路径，不会破坏工程里的引用。别名只存在本机，可以随时取消。',
  op: { kind: 'action' },
}

if (ops.some((op) => op.id === OP.id)) {
  console.log('契约里已有 file.alias，跳过')
} else {
  ops.push(OP)
  const body = Array.isArray(contract) ? ops : contract
  fs.writeFileSync(contractPath, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  console.log('已加入 file.alias')
}
console.log(`契约操作总数：${ops.length}`)
