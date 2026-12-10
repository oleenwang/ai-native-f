// 按**变更**跑变异测试（PIT 的官方建议：limit analysis to the code you are changing）。
//
// 为什么不是"给每个模块算一个 80%"：
//   1. PIT 的 FAQ 直接写 —— 最有效的用法是限制在正在改的代码上
//   2. 全库跑一次要 30+ 分钟，没人会在提交前跑，于是门禁形同虚设
//   3. 存量模块的分数会被"调参旋钮"和不可达分支稀释，硬凑 80 只能靠测内部
//
// 用法：
//   node tools/mutation-changed.mjs                  # 相对 origin/main 的变更
//   node tools/mutation-changed.mjs --base=HEAD~3    # 指定基线
//   node tools/mutation-changed.mjs --files=a.cjs,b.cjs
//
// 行为：
//   - 变更里没有任何受监控模块 → 直接通过（exit 0），打印原因
//   - 有 → 只对这些文件跑 Stryker，并要求 ≥ 阈值

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const nodeExe = process.execPath

const arg = (name, fallback) => {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

const git = (args) =>
  execFileSync('git', args, { cwd: weaveRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

/** 受监控的模块清单来自 stryker.all.json（唯一事实源）。 */
const watched = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'stryker.all.json'), 'utf8')).mutate

/** 变更文件：优先用显式列表，否则跟基线比。 */
function changedFiles() {
  const explicit = arg('files')
  if (explicit) return explicit.split(',').map((name) => name.trim()).filter(Boolean)

  const base = arg('base') ?? 'origin/main'
  let raw
  try {
    raw = git(['diff', '--name-only', '--diff-filter=ACMR', base])
  } catch {
    // 没有 origin/main（本地仓库常见）：退一步比 HEAD~1
    raw = git(['diff', '--name-only', '--diff-filter=ACMR', 'HEAD~1'])
  }
  // 未提交的改动也算
  const unstaged = git(['diff', '--name-only', '--diff-filter=ACMR'])
  const staged = git(['diff', '--name-only', '--diff-filter=ACMR', '--cached'])
  return `${raw}\n${unstaged}\n${staged}`.split('\n').map((line) => line.trim()).filter(Boolean)
}

const touched = [...new Set(changedFiles())].filter((file) => watched.includes(file))

if (touched.length === 0) {
  console.log('变异门禁：本次变更没有动到受监控的模块，跳过（这是正常结果，不是失败）')
  console.log(`受监控模块：${watched.join(', ')}`)
  process.exit(0)
}

console.log(`变异门禁：本次改到了 ${touched.length} 个受监控模块`)
for (const file of touched) console.log(`  - ${file}`)

const result = execFileSync(
  nodeExe,
  [path.join(weaveRoot, 'node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js'), 'run', 'stryker.all.json', '--mutate', touched.join(',')],
  { cwd: weaveRoot, stdio: 'inherit' },
)
process.exit(result?.status ?? 0)
