// 全套回归运行器。
//
// 存在理由：套件之间会互相污染。每个 verify 脚本都会启动 Electron、占用固定
// 端口、往 tools/.xxx-userdata 写状态；上一个没退干净，下一个就可能在
// "weave_get_context 超时"这类地方失败——而代码其实没问题。
// 用 PowerShell 循环跑时就踩过这个坑：单独跑 21/21，批量跑失败。
//
// 所以这个脚本在每个套件之前做三件事：杀残留进程、清理该套件自己的 userData、
// 给它一个独立端口前缀。失败一次就重试一次（仍失败才算真失败）。

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const nodeExe = process.execPath

const SUITES = [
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
  { name: '安装器', file: 'verify-installer.mjs', ui: false },
  { name: '打包', file: 'verify-package.mjs', ui: true },
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 等到确实没有残留进程为止（不只是发一条 taskkill）。
 *
 * 只发 taskkill 是不够的：命令返回时进程往往还在退出过程中，它仍占着端口与
 * userData；下一个套件立刻启动就会撞上"看不到刚写的文件""端口被占"这类
 * 假失败。所以这里轮询到计数归零或超时。
 */
async function waitForNoStrays(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let alive = 0
    for (const image of ['electron.exe', 'chrome.exe', 'Weave.exe']) {
      try {
        const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/NH'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        if (out.includes(image)) alive += 1
      } catch {
        /* tasklist 缺失时放弃计数，直接按超时离开 */
        alive = 0
        break
      }
    }
    if (alive === 0) return
    await sleep(250)
  }
}

function killStrays() {
  for (const image of ['electron.exe', 'chrome.exe', 'Weave.exe']) {
    try {
      execFileSync('taskkill', ['/F', '/IM', image, '/T'], { stdio: 'ignore' })
    } catch {
      /* 没有该进程时 taskkill 返回非零，正常 */
    }
  }
}

/** 清理可能被上一个套件占用的 userData 目录。 */
function cleanUserData() {
  const dirs = fs
    .readdirSync(here, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('.'))
    .map((entry) => path.join(here, entry.name))
  for (const dir of dirs) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
        break
      } catch {
        // 同步等待：这里不值得为退避引入异步状态机
        const until = Date.now() + 300
        while (Date.now() < until) {
          /* spin */
        }
      }
    }
  }
}

/** 跑一个套件，返回 { pass, total, output }。 */
function runSuite(suite, attempt) {
  return new Promise((resolve) => {
    const child = spawn(nodeExe, [path.join(here, suite.file)], {
      cwd: weaveRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // 每个套件给一组独立端口，避免和上一次的 TIME_WAIT 撞车
        WEAVE_ELECTRON_PORT: String(9500 + attempt * 13 + Math.floor(Math.random() * 11)),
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
      const match = output.match(/(\d+)\/(\d+)[^\n]*checks passed/)
      if (match) {
        resolve({ pass: Number(match[1]), total: Number(match[2]), output })
        return
      }
      // 中文汇总（"26/26 通过"）也认
      const cn = output.match(/(\d+)\/(\d+)\s*通过/)
      if (cn) {
        resolve({ pass: Number(cn[1]), total: Number(cn[2]), output })
        return
      }
      resolve({ pass: 0, total: 0, output })
    })
  })
}

const results = []
let totalPass = 0
let totalAll = 0

for (const [index, suite] of SUITES.entries()) {
  process.stdout.write(`${String(index + 1).padStart(2, '0')} ${suite.name} … `)
  killStrays()
  await waitForNoStrays()
  cleanUserData()
  await sleep(suite.ui ? 800 : 150)

  let result = await runSuite(suite, index)
  let retried = false
  for (let attempt = 0; attempt < 2 && (result.pass !== result.total || result.total === 0); attempt += 1) {
    // 一次重试：把"环境噪声"和"真回归"分开
    retried = true
    process.stdout.write('(重试) ')
    killStrays()
    await waitForNoStrays()
    cleanUserData()
    await sleep(1500)
    result = await runSuite(suite, index + 100)
  }

  totalPass += result.pass
  totalAll += result.total
  const ok = result.total > 0 && result.pass === result.total
  console.log(ok ? `${result.pass}/${result.total}${retried ? ' (重试后)' : ''}` : `失败 ${result.pass}/${result.total}`)
  results.push({ ...suite, ...result, ok, retried })
}

console.log('')
for (const item of results) {
  if (!item.ok) {
    console.log(`--- ${item.name} 输出尾部 ---`)
    console.log(item.output.split('\n').slice(-18).join('\n'))
  }
}

const failed = results.filter((item) => !item.ok)
console.log(`\n${totalPass} / ${totalAll} 项通过，${results.length - failed.length}/${results.length} 个套件全绿`)
if (failed.length) {
  console.log(`失败套件: ${failed.map((item) => item.name).join(', ')}`)
  process.exit(1)
}
