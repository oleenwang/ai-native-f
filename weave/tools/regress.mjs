// 全套回归运行器。
//
// 设计约束（都是踩过的坑）：
//
// 1. **不能按镜像名杀进程。** 原来的实现每个套件前 `taskkill /F /IM electron.exe`
//    + `/IM chrome.exe`，于是两个 regress 同时跑会互相杀，甚至把用户自己开着的
//    Chrome 一起杀掉。现在只杀**自己 spawn 出来的那个进程树**（/PID + /T）。
//
// 2. **不能删 tools 下所有点目录。** 那会把别的实例正在用的 userData、以及
//    开发者自己的调试目录一起删掉。现在每个套件拿到 `WEAVE_RUN_ID`，userData
//    带后缀（见 tools/suite-env.mjs），清场只删本次 run 的目录。
//
// 3. **不能抢固定端口。** 现在每个套件从系统要一个空闲端口，通过
//    `WEAVE_ELECTRON_PORT` 传进去。
//
// 结果：同一台机器上可以同时跑多个 regress，互不干扰。
//
// 用法：
//   node tools/regress.mjs              跑全部
//   node tools/regress.mjs --only=撤销   只跑名字匹配的套件

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { freePort } from './suite-env.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const nodeExe = process.execPath

/** 本次运行的唯一 id：隔离 userData、区分日志。 */
const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`

const SUITES = [
  // ---- small 层：纯逻辑，毫秒级，失败定位快 ----
  { name: '属性不变量', file: 'verify-properties.mjs', ui: false },
  { name: '崩溃安全', file: 'verify-crash-safety.mjs', ui: false },
  // ---- medium 层：真实 Electron / 临时盘 ----
  { name: '主进程契约', file: 'verify-main-contract.mjs', ui: true },
  { name: 'AI接入端到端', file: 'verify-mcp-e2e.mjs', ui: true },
  { name: '浏览交互', file: 'verify-browse-ux.mjs', ui: true },
  { name: '拼音搜索', file: 'verify-pinyin.mjs', ui: false },
  { name: '架构体检', file: 'verify-architecture.mjs', ui: false },
  { name: '文档数字', file: 'verify-doc-numbers.mjs', ui: false },
  { name: '全局搜索', file: 'verify-quick-search.mjs', ui: false },
  { name: '文件别名', file: 'verify-aliases.mjs', ui: false },
  { name: 'TDZ 检查', file: 'verify-tdz.mjs', ui: false },
  { name: '浏览器原型', file: 'check.mjs', ui: false },
  { name: 'Electron', file: 'verify-electron.mjs', ui: true },
  { name: '地址栏', file: 'verify-locationbar.mjs', ui: true },
  { name: '知识层', file: 'verify-folder-core.mjs', ui: false },
  { name: 'MCP', file: 'verify-mcp.mjs', ui: true },
  { name: '知识层MCP', file: 'verify-mcp-knowledge.mjs', ui: true },
  { name: '搜索', file: 'verify-search.mjs', ui: false },
  { name: '缩略图', file: 'verify-thumbnails.mjs', ui: true },
  { name: '预览', file: 'verify-previews.mjs', ui: true },
  { name: 'Office预览', file: 'verify-office.mjs', ui: false },
  { name: '更新', file: 'verify-updater.mjs', ui: false },
  { name: '摄入', file: 'verify-ingest.mjs', ui: false },
  { name: '标签', file: 'verify-tags.mjs', ui: false },
  { name: '云文档', file: 'verify-cloud-adapter.mjs', ui: true },
  { name: 'Slot', file: 'verify-slots.mjs', ui: true },
  { name: '对比', file: 'verify-compare.mjs', ui: false },
  { name: '窗口化', file: 'verify-view-virtual.mjs', ui: false },
  { name: '索引', file: 'verify-index.mjs', ui: false },
  { name: '重命名', file: 'verify-rename.mjs', ui: false },
  { name: 'AI接入', file: 'verify-ai-providers.mjs', ui: false },
  { name: '授权', file: 'verify-grants.mjs', ui: true },
  { name: '撤销', file: 'verify-undo.mjs', ui: true },
  { name: '操作预演', file: 'verify-ops-preview.mjs', ui: true },
  { name: '任务', file: 'verify-jobs.mjs', ui: false },
  { name: '内容哈希', file: 'verify-hash.mjs', ui: false },
  { name: '安装器', file: 'verify-installer.mjs', ui: false },
  { name: '扩展市场', file: 'verify-p2-ext.mjs', ui: false },
  { name: '范围与Git', file: 'verify-p2-range-git.mjs', ui: true },
  { name: '打包', file: 'verify-package.mjs', ui: true },
  { name: '异常注入', file: 'verify-anomaly.mjs', ui: false },
  { name: '状态完整性', file: 'verify-state-integrity.mjs', ui: true },
  { name: '交付形态', file: 'verify-packaged.mjs', ui: true },
  { name: '用户旅程', file: 'verify-user-journey.mjs', ui: true },
  { name: '标签持久化', file: 'verify-tabs-persist.mjs', ui: true },
  { name: '预览时序', file: 'verify-hover-timing.mjs', ui: true },
]

const onlyArg = process.argv.find((arg) => arg.startsWith('--only='))
const only = onlyArg ? onlyArg.slice('--only='.length) : ''
// 既认中文套件名，也认文件名 —— 后者方便从脚本里用 ASCII 指定。
const selected = only
  ? SUITES.filter((suite) => suite.name.includes(only) || suite.file.includes(only))
  : SUITES

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 杀掉一个进程树（只杀我们自己起的那个）。 */
function killTree(pid) {
  if (!pid) return
  try {
    execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' })
  } catch {
    /* 已经退出，正常 */
  }
}

/**
 * 删掉本次 run 的 userData。
 *
 * 只碰带 RUN_ID 后缀的目录 —— 别的实例的、以及开发者自己的调试目录都不动。
 */
function cleanOwnUserData() {
  const bases = [here, path.join(weaveRoot, 'shots')]
  for (const base of bases) {
    let entries = []
    try {
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!entry.name.startsWith('.')) continue
      if (!entry.name.includes(RUN_ID)) continue
      const target = path.join(base, entry.name)
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          fs.rmSync(target, { recursive: true, force: true })
          break
        } catch {
          const until = Date.now() + 300
          while (Date.now() < until) {
            /* spin */
          }
        }
      }
    }
  }
}

/** 跑一个套件，返回 { pass, total, output }。 */
function runSuite(suite, port) {
  return new Promise((resolve) => {
    const child = spawn(nodeExe, [path.join(here, suite.file)], {
      cwd: weaveRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        WEAVE_RUN_ID: RUN_ID,
        WEAVE_ELECTRON_PORT: String(port),
      },
    })
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('close', () => {
      // 子进程退出后，把它可能残留的 Electron 子树清掉（只针对这一棵树）。
      killTree(child.pid)
      /* 解析套件的计数输出。
       *
       * 宽松一点：接受 `N/N <任意标签> passed`。之前只认字面的 "checks passed"，
       * 而 createChecker 的 finish() 输出的是 `N/N browse ux checks passed` 之外的
       * 各种写法 —— 一旦某个套件换个标签，回归就静默变成"0/0 无法解析"。
       * 宁可宽松，也不要让"标签变了"看起来像"测试挂了"。 */
      const match = output.match(/(\d+)\/(\d+)[^\n]*\bpassed\b/i)
      if (match) {
        resolve({ pass: Number(match[1]), total: Number(match[2]), output })
        return
      }
      const cn = output.match(/(\d+)\/(\d+)\s*通过/)
      if (cn) {
        resolve({ pass: Number(cn[1]), total: Number(cn[2]), output })
        return
      }
      /* 解析不到计数 = 套件的输出格式变了（或它根本没跑起来）。
       *
       * 以前这里返回 { pass: 0, total: 0 }，于是套件显示成"0/0 失败"——
       * 看起来像测试失败，其实是**回归自己看不懂输出了**。这两种情况必须分开：
       * 一个是真失败，一个是回归坏了。混在一起会让人去改没坏的测试。 */
      const crashed = !/checks passed|项通过/.test(output)
      resolve({
        pass: 0,
        total: 0,
        output,
        error: crashed
          ? '套件没有输出任何计数（可能进程启动就退出了）'
          : '套件输出格式变了，回归解析不到计数',
      })
    })
  })
}

const results = []
let totalPass = 0
let totalAll = 0

console.log(`run ${RUN_ID} · ${selected.length} 个套件\n`)

for (const [index, suite] of selected.entries()) {
  process.stdout.write(`${String(index + 1).padStart(2, '0')} ${suite.name} … `)
cleanOwnUserData()
  if (suite.ui) await sleep(300)

  const port = await freePort()
  let result = await runSuite(suite, port)
  let retried = false
  if (result.pass !== result.total || result.total === 0) {
    retried = true
    process.stdout.write('(重试) ')
cleanOwnUserData()
    await sleep(800)
    result = await runSuite(suite, await freePort())
  }

  totalPass += result.pass
  totalAll += result.total
  const ok = result.total > 0 && result.pass === result.total
  console.log(
    ok
      ? `${result.pass}/${result.total}${retried ? ' (重试后)' : ''}`
      : result.error
        ? `无法解析  ${result.error}`
        : `失败 ${result.pass}/${result.total}`,
  )
  results.push({ ...suite, ...result, ok, retried })
}

/* 把这次回归的实际结果写下来：文档里引用的数字必须与它一致。
 * 少了这一步，"README 写着 1243 项通过"这种事会一直烂在文档里没人发现。
 *
 * 顺便校验 README 里写的检查总数 —— 文档数字过期是这个项目反复出现的问题，
 * 让回归自己抓比靠人记得更新可靠。 */
const readmePath = path.resolve(weaveRoot, '..', 'README.md')
try {
  const readmeText = fs.readFileSync(readmePath, 'utf8')
  const claimed = readmeText.match(/(\d+) \/ (\d+) 项通过/)
  if (claimed && Number(claimed[2]) !== totalAll) {
    console.log(`⚠ README 写的检查总数是 ${claimed[2]}，这次回归实际 ${totalAll} —— 请更新 README`)
  }
} catch {
  /* README 不存在就算了 */
}
try {
  fs.mkdirSync(path.join(weaveRoot, 'shots'), { recursive: true })
  fs.writeFileSync(
    path.join(weaveRoot, 'shots', '.last-regression.json'),
    JSON.stringify({ total: totalAll, pass: totalPass, suites: results.length, at: new Date().toISOString() }, null, 2),
    'utf8',
  )
} catch {
  /* 写不出来也不该让回归失败 */
}
cleanOwnUserData()

console.log('')
for (const item of results) {
  if (!item.ok) {
    console.log(`--- ${item.name} 输出尾部 ---`)
    console.log(item.output.split('\n').slice(-18).join('\n'))
  }
}

const failed = results.filter((item) => !item.ok)

/* flake = 第一次失败、重试后通过。
 *
 * 按测试策略，这个数**必须为 0**：重试能把不稳定藏起来，但它没有让产品
 * 更可靠，只是让报告更好看。出现就说明有测试在靠运气，要修根因
 * （等条件而不是等时间、隔离端口/目录、用有序关闭），而不是接受它。 */
const flaked = results.filter((item) => item.ok && item.retried)

console.log(
  `\n${totalPass} / ${totalAll} 项通过，${results.length - failed.length}/${results.length} 个套件全绿`,
)
if (flaked.length) {
  console.log(`flake ${flaked.length} 个（第一次失败、重试才过，必须修根因）：${flaked.map((item) => item.name).join(', ')}`)
} else {
  console.log('flake 0 个（没有任何套件靠重试变绿）')
}
if (failed.length) {
  console.log(`失败套件: ${failed.map((item) => item.name).join(', ')}`)
  process.exit(1)
}
