// 核对架构文档里的数字与代码实际是否一致。
//
// 文档里的数字会过期，而"过期且没人发现"的数字比没有更糟 —— 它会让人
// 按错误的规模做决策。这个脚本让文档数字变成**可验证的**。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')

let failures = 0
let passed = 0
const check = (label, ok, detail = '') => {
  if (ok) {
    passed += 1
    return
  }
  failures += 1
  console.log(`FAIL  ${label}${detail ? '  -- ' + detail : ''}`)
}

const contract = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'contract', 'operations.json'), 'utf8'))
const ops = Array.isArray(contract) ? contract : (contract.operations ?? contract.ops)
const main = fs.readFileSync(path.join(weaveRoot, 'electron', 'main.cjs'), 'utf8')
const generated = fs.readFileSync(path.join(weaveRoot, 'electron', 'generated', 'mcp-tools.generated.cjs'), 'utf8')
const regress = fs.readFileSync(path.join(weaveRoot, 'tools', 'regress.mjs'), 'utf8')
const doc = fs.readFileSync(path.join(weaveRoot, 'docs', 'architecture.md'), 'utf8')

const ipcCount = new Set([...main.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1])).size
const toolCount = new Set([...generated.matchAll(/"name":\s*"(weave_[a-z_]+)"/g)].map((m) => m[1])).size
const suiteCount = new Set([...regress.matchAll(/\{ name: '([^']+)', file: '([^']+)'/g)].map((m) => m[2])).size
const actionCount = ops.filter((op) => op.op?.kind === 'action').length
const mcpCount = ops.filter((op) => op.op?.kind === 'mcp').length

// 拼音内核的字表规模（直接 require，别用正则抠 —— STATS 是算出来的）
const { createRequire } = await import('node:module')
const require = createRequire(import.meta.url)
const { STATS } = require(path.join(weaveRoot, 'electron', 'search-pinyin.cjs'))
const characterCount = STATS.characters

// README 在仓库根，不在 weave/ 下
const readmePath = path.resolve(weaveRoot, '..', 'README.md')
const readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : ''

// 回归跑完会把实际总数写到这个文件 —— README 里的数字必须与它一致。
// 这样"文档过期"会在下次回归时被抓到，而不是等读者发现。
const lastRunPath = path.join(weaveRoot, 'shots', '.last-regression.json')
const lastRun = fs.existsSync(lastRunPath) ? JSON.parse(fs.readFileSync(lastRunPath, 'utf8')) : null
const checkCount = lastRun?.total ?? 0

// 文档里出现的数字必须与实际一致
const expects = [
  ['契约操作数', ops.length, /contract\/operations\.json\s*←\s*唯一事实源（(\d+) 个操作）/, doc],
  ['MCP 工具数', toolCount, /(\d+) 个 MCP 工具/, doc],
  ['套件数', suiteCount, /\*\*(\d+) 个套件，按缺陷类别组织\*\*/, doc],
]
for (const [label, actual, pattern, source] of expects) {
  const found = source.match(pattern)
  if (!found) {
    check(`能找到 ${label}`, false, `没匹配到 ${pattern}`)
    continue
  }
  check(`${label} 与实际一致（${actual}）`, Number(found[1]) === actual, `文档写 ${found[1]}`)
}

/* README 的**套件数**必须与清单一致（静态可数，随时可验）。
 *
 * README 里的"检查项总数"只有回归跑完才知道，所以不在这里校验 ——
 * 由 regress 自己在收尾时校验（它知道真实总数）。 */
const readmeSuites = readme.match(/(\d+) \/ (\d+) 个套件全绿/)
check(
  `README 的套件数与套件清单一致（${suiteCount}）`,
  Boolean(readmeSuites) && Number(readmeSuites[2]) === suiteCount,
  readmeSuites ? `README 写 ${readmeSuites[2]}` : 'README 里没找到',
)

// 架构文档里的套件数同样要一致
const docSuites = doc.match(/\*\*(\d+) 个套件，按缺陷类别组织\*\*/)
check(
  `架构文档的套件数与清单一致（${suiteCount}）`,
  Boolean(docSuites) && Number(docSuites[1]) === suiteCount,
  docSuites ? `文档写 ${docSuites[1]}` : '文档里没找到',
)

// 拼音内核的数字
check('架构文档的拼音表规模与代码一致', doc.includes(String(characterCount)) || characterCount === 0, `代码 ${characterCount} 汉字`)

console.log(
  `实测：契约 ${ops.length} 个操作（${actionCount} 动作 / ${mcpCount} MCP 工具）、` +
    `IPC ${ipcCount} 个、套件 ${suiteCount} 个、拼音 ${characterCount} 汉字`,
)
/* 计数输出：回归靠正则 `(\d+)/(\d+) ... checks passed` 解析结果，格式必须统一，
 * 否则会被当成"无法解析"（而不是失败）—— 两种情况要分得清。 */
const total = passed + failures
console.log(`${passed}/${total} doc-numbers checks passed`)
process.exit(failures === 0 ? 0 : 1)
