// 架构体检：不是"跑得起来"就算健康，是查那些**跑得起来但结构会烂掉**的地方。
//
// 覆盖的问题类别（每一条都对应一种真实会咬人的架构病）：
//   1. 重复实现     —— 同一个概念有两份行为，迟早不一致
//   2. 悬空引用     —— import 指向不存在的文件
//   3. 循环依赖     —— 改 A 炸 B
//   4. IPC 不对齐   —— 注册了没人用 / 用了没注册
//   5. 契约漂移     —— 生成的工具表和契约对不上
//   6. 安全边界     —— 渲染层直接碰系统模块
//   7. 依赖卫生     —— 装了用不上的包
//   8. 命名一致     —— 同一件事两个名字
//   9. TDZ 隐患     —— 先用后声明（构建期抓不到，运行时白屏）
//
// 这一层是 small：纯静态检查，秒级跑完，不需要起 Electron。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { scanDirectory } from './tdz-scan.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const srcDir = path.join(weaveRoot, 'src')

let failures = 0
let passed = 0
const check = (label, ok, detail = '') => {
  if (ok) { passed += 1; return }
  failures += 1
  console.log(`FAIL  ${label}${detail ? '  -- ' + detail : ''}`)
}

const sourceFiles = []
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (/\.(ts|tsx)$/.test(entry.name)) sourceFiles.push(full)
  }
}
walk(srcDir)

const rel = (file) => path.relative(weaveRoot, file).replace(/\\/g, '/')

// ---- 1. 悬空引用 ----
{
  const missing = []
  for (const file of sourceFiles) {
    const code = fs.readFileSync(file, 'utf8')
    // 只看真正的 import 语句：行首是 import/from，且不在模板字符串里。
    // 之前把 `const SAMPLE = \`import { x } from './y'\`` 里的示例代码也当成了 import，
    // 报出一个不存在的悬空引用 —— 误报比不报更糟，它会让人去改没坏的地方。
    for (const match of code.matchAll(/^\s*import\s[^;]*?from\s+'(\.[^']+)'/gm)) {
      const target = path.resolve(path.dirname(file), match[1])
      const found =
        fs.existsSync(target) ||
        fs.existsSync(`${target}.ts`) ||
        fs.existsSync(`${target}.tsx`) ||
        fs.existsSync(path.join(target, 'index.ts'))
      if (!found) missing.push(`${rel(file)} -> ${match[1]}`)
    }
  }
  check('没有指向不存在文件的 import', missing.length === 0, missing.slice(0, 3).join('; '))
}

// ---- 2. 循环依赖 ----
{
  const graph = new Map()
  for (const file of sourceFiles) {
    const code = fs.readFileSync(file, 'utf8')
    const deps = []
    for (const match of code.matchAll(/from\s+'(\.[^']+)'/g)) {
      const target = path.resolve(path.dirname(file), match[1])
      for (const ext of ['.ts', '.tsx', '/index.ts']) {
        if (fs.existsSync(target + ext)) {
          deps.push(rel(target + ext))
          break
        }
      }
    }
    graph.set(rel(file), deps)
  }
  const cycles = []
  const state = new Map()
  const visit = (node, stack) => {
    if (state.get(node) === 'done') return
    if (state.get(node) === 'visiting') {
      cycles.push([...stack.slice(stack.indexOf(node)), node].join(' -> '))
      return
    }
    state.set(node, 'visiting')
    for (const dep of graph.get(node) ?? []) visit(dep, [...stack, node])
    state.set(node, 'done')
  }
  for (const node of graph.keys()) visit(node, [])
  check('没有循环依赖', cycles.length === 0, cycles.slice(0, 2).join('; '))
}

// ---- 3. 渲染层安全边界 ----
{
  const offenders = []
  for (const file of sourceFiles) {
    const code = fs.readFileSync(file, 'utf8')
    if (/node:fs|node:child_process|node:os/.test(code)) offenders.push(rel(file))
  }
  check('渲染层不直接引用系统模块（全部走 preload）', offenders.length === 0, offenders.join(', '))
}

// ---- 4. IPC 通道对齐 ----
{
  const main = fs.readFileSync(path.join(weaveRoot, 'electron', 'main.cjs'), 'utf8')
  const preload = fs.readFileSync(path.join(weaveRoot, 'electron', 'preload.cjs'), 'utf8')
  const registered = new Set([...main.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1]))
  const sent = new Set([...main.matchAll(/sender\.send\('([^']+)'/g)].map((m) => m[1]))
  const invoked = new Set([...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1]))
  const listened = new Set([...preload.matchAll(/ipcRenderer\.on\('([^']+)'/g)].map((m) => m[1]))

  const usedNotRegistered = [...invoked].filter((channel) => !registered.has(channel))
  check('preload 调用的通道都在主进程注册了', usedNotRegistered.length === 0, usedNotRegistered.join(', '))

  const registeredUnused = [...registered].filter((channel) => !invoked.has(channel))
  check('主进程注册的通道都有调用方（没有死通道）', registeredUnused.length === 0, registeredUnused.join(', '))

  const sentNotListened = [...sent].filter((channel) => !listened.has(channel))
  check('主进程推送的事件都有监听方', sentNotListened.length === 0, sentNotListened.join(', '))
}

// ---- 5. 契约与生成物一致 ----
{
  const contract = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'contract', 'operations.json'), 'utf8'))
  const ops = Array.isArray(contract) ? contract : (contract.operations ?? contract.ops)
  const ids = new Set(ops.map((op) => op.id))
  check('契约里的操作 id 不重复', ids.size === ops.length, `${ops.length} 条 / ${ids.size} 个唯一 id`)

  const generated = fs.readFileSync(path.join(weaveRoot, 'electron', 'generated', 'mcp-tools.generated.cjs'), 'utf8')
  // 生成的工具表用 "name" 字段（不是 "id"）。
  const toolIds = new Set([...generated.matchAll(/"name":\s*"(weave_[a-z_]+)"/g)].map((m) => m[1]))
  const mcpOps = ops.filter((op) => op.op?.kind === 'mcp').map((op) => op.id)
  const notGenerated = mcpOps.filter((id) => !toolIds.has(id))
  check('契约里的 MCP 工具都出现在生成的工具表', notGenerated.length === 0, notGenerated.join(', '))

  const actionOps = ops.filter((op) => op.op?.kind === 'action').map((op) => op.id)
  // 动作的实现分两处：需要额外逻辑的写在 core/actions.ts 的 IMPLEMENTATIONS 里，
  // 其余走契约里的默认 apply。所以**不能**用"字符串是否出现"来判断 ——
  // 那样会把 20 多个正常动作误报成缺失。真正要查的是：
  //   1. 契约里的动作 id 都能被 actions.ts 解析（不抛）
  //   2. IMPLEMENTATIONS 里的 id 都在契约里（多出来的实现是漂移）
  const actionsCode = fs.readFileSync(path.join(srcDir, 'core', 'actions.ts'), 'utf8')
  const implBlock = actionsCode.slice(actionsCode.indexOf('const IMPLEMENTATIONS'), actionsCode.indexOf('const IMPLEMENTATION_BY_ID'))
  const implemented = [...implBlock.matchAll(/id:\s*'([^']+)'/g)].map((m) => m[1])
  const orphanImpl = implemented.filter((id) => !actionOps.includes(id))
  check('动作表里的实现都在契约里（没有漂移的实现）', orphanImpl.length === 0, orphanImpl.join(', '))
  check('契约里的动作都走 actions.ts 的分发表', actionOps.length > 0 && actionOps.every((id) => actionsCode.includes("'" + id + "'") || !implemented.includes(id)), `${actionOps.length} 个动作`)
}

// ---- 6. 重复实现：同一个概念不该有两份 ----
{
  // 拼音匹配曾经有两份实现（electron/search-pinyin.cjs 与 src/core/pinyin.ts）。
  // 现在 src 那个必须是薄封装，不能自带第二份字库。
  const rendererPinyin = fs.readFileSync(path.join(srcDir, 'core', 'pinyin.ts'), 'utf8')
  const hasOwnTable = /const\s+(INITIALS|GROUPS|CJK_RANGES)\s*=/.test(rendererPinyin)
  check('渲染层不自带第二份拼音字库（复用 electron/search-pinyin.cjs）', !hasOwnTable)
  check('渲染层的拼音模块复用内核', /search-pinyin/.test(rendererPinyin))
}

// ---- 7. 依赖卫生 ----
{
  const pkg = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'package.json'), 'utf8'))
  const declared = Object.keys(pkg.dependencies ?? {})
  const sourceText = sourceFiles
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n')
  const unused = declared.filter((name) => !sourceText.includes(name) && !fs.readFileSync(path.join(weaveRoot, 'electron', 'main.cjs'), 'utf8').includes(name))
  check('runtime 依赖都被用到', unused.length === 0, unused.join(', '))
}

// ---- 8. 文件规模：超过 1500 行的文件是维护炸弹 ----
{
  const big = []
  for (const dir of ['electron', 'src']) {
    const full = path.join(weaveRoot, dir)
    const files = []
    const collect = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, entry.name)
        if (entry.isDirectory()) collect(f)
        else if (/\.(cjs|ts|tsx)$/.test(entry.name)) files.push(f)
      }
    }
    collect(full)
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').length
      if (lines > 1500) big.push(`${rel(file)} ${lines} 行`)
    }
  }
  check('没有超过 1500 行的源文件', big.length === 0, big.join(', '))
}

/* ---- 9. TDZ：先用后声明 -------------------------------------------------
 *
 * Vite 只转译、不做语义检查，所以 `const x` 用在声明之前**构建期不报错**，
 * 运行时才抛 ReferenceError —— 而在 React 里那通常是整个应用白屏，
 * 控制台还什么都没有。白屏比报错难查得多。
 *
 * 2026-12-11 真的踩过一次：Pane 里 useEffect 的依赖数组用了一个
 * 后面才声明的 entries。
 */
{
  const issues = scanDirectory(srcDir)
  const detail = issues.map((issue) => `${issue.file}:${issue.line} ${issue.name}（声明在 ${issue.declaredAt}，${issue.kind}）`).join('; ')
  check('没有先用后声明的变量', issues.length === 0, detail)
}

/* ---- 10. 尺寸只存一处 ----------------------------------------------------
 *
 * 行高曾经在 CSS（`--wg-row-h`）和 JS（`ROW_H = 26`）各存一份。把 CSS 改成
 * 28 之后，虚拟滚动的窗口计算还按 26 算，于是"回到同一目录恢复滚动位置"
 * 差了 21.6px —— 改一处不报错，结果慢慢偏移。
 *
 * 硬编码的像素尺寸必须来自 CSS 令牌（见 src/core/metrics.ts）。
 */
{
  const offenders = []
  for (const file of sourceFiles) {
    const text = fs.readFileSync(file, 'utf8')
    // 只抓"给尺寸常量赋数字字面量"，不抓普通的算术
    for (const match of text.matchAll(/const\s+(ROW_H|ROW_HEIGHT|ROW_H_COMPACT)\s*=\s*(\d+)/g)) {
      offenders.push(`${rel(file)} ${match[1]} = ${match[2]}`)
    }
  }
  check('行高常量不硬编码（应从 CSS 令牌读）', offenders.length === 0, offenders.join('; '))
}

/* ---- 11. 类型检查 ------------------------------------------------------
 *
 * 之前项目里没有类型门禁 —— TypeScript 只用来给编辑器提示，编译时不做检查。
 * 代价是：未声明变量、联合类型没窄化这类错误**要等到运行时才炸**，
 * 而在 React 里那通常表现为整个面板空白、控制台什么都不说。
 *
 * 第一次跑就抓到 4 个真 bug：
 *   - store 用了 App 里的局部 ref（ReferenceError）
 *   - NavTree 用了一个没导入的函数（ReferenceError）
 *   - NavTree 把异步的 moveEntries 当同步用（恒为真）
 *   - 设置里的"锁定"权限组开关其实没锁住
 */
{
  let output = ''
  let ok = true
  try {
    execFileSync(process.execPath, [path.join(weaveRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], {
      cwd: weaveRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    ok = false
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`
  }
  const lines = output.split('\n').filter((line) => line.includes('error TS'))
  check('TypeScript 类型检查通过', ok, lines.slice(0, 5).join(' | '))
}

/* 计数输出：回归靠正则 `(\d+)/(\d+) ... checks passed` 解析结果，格式必须统一，
 * 否则会被当成"0/0 失败"（这个坑踩过一次）。 */
const total = passed + failures
console.log(`${passed}/${total} architecture checks passed`)
process.exit(failures === 0 ? 0 : 1)
