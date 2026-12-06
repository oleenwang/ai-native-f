// 启动开发版。
//
// 存在理由：原来的「启动.cmd」每次都跑一遍 vite build，那是 2.5 秒——而绝大多数
// 时候源码根本没变，纯粹白等。这里先比时间戳，只在真的过期时才构建，然后从
// Node 直接 detached 起 Electron（省掉 powershell 那一跳）。
//
// 用法：
//   node tools/dev-launch.mjs            需要时构建，然后启动
//   node tools/dev-launch.mjs --rebuild  强制重新构建
//   node tools/dev-launch.mjs --no-build 完全不构建（调试构建问题时用）

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const args = process.argv.slice(2)
const forceRebuild = args.includes('--rebuild')
const skipBuild = args.includes('--no-build')

/** 参与 vite 构建的输入。electron/ 下的文件不参与——那是主进程，不打包。 */
const BUILD_INPUTS = ['src', 'index.html', 'vite.config.ts', 'package.json']
const BUILD_OUTPUT = path.join(weaveRoot, 'dist', 'index.html')

/** 目录里最新的 mtime（毫秒）。目录不存在就当 0。 */
function newestMtime(target) {
  let newest = 0
  const visit = (current) => {
    let stat
    try {
      stat = fs.statSync(current)
    } catch {
      return
    }
    if (stat.isDirectory()) {
      let entries
      try {
        entries = fs.readdirSync(current)
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry === 'node_modules' || entry === 'dist') continue
        visit(path.join(current, entry))
      }
      return
    }
    newest = Math.max(newest, stat.mtimeMs)
  }
  visit(target)
  return newest
}

function isBuildStale() {
  if (!fs.existsSync(BUILD_OUTPUT)) return { stale: true, reason: 'dist 不存在' }
  let outputTime = 0
  try {
    outputTime = fs.statSync(BUILD_OUTPUT).mtimeMs
  } catch {
    return { stale: true, reason: 'dist 读不到' }
  }
  let newestInput = 0
  let newestPath = ''
  for (const input of BUILD_INPUTS) {
    const full = path.join(weaveRoot, input)
    const time = newestMtime(full)
    if (time > newestInput) {
      newestInput = time
      newestPath = input
    }
  }
  if (newestInput > outputTime) {
    const seconds = Math.round((newestInput - outputTime) / 1000)
    return { stale: true, reason: `${newestPath} 比 dist 新 ${seconds} 秒` }
  }
  return { stale: false, reason: '' }
}

const nodeExe = process.execPath
const viteBin = path.join(weaveRoot, 'node_modules', 'vite', 'bin', 'vite.js')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')

if (!fs.existsSync(electronExe)) {
  console.error(`[错误] 找不到 Electron 运行时：${electronExe}`)
  process.exit(1)
}

const { stale, reason } = forceRebuild ? { stale: true, reason: '--rebuild' } : isBuildStale()
const shouldBuild = !skipBuild && stale

if (skipBuild) {
  console.log('[构建] 已跳过（--no-build）')
} else if (shouldBuild) {
  console.log(`[构建] 需要重新构建（${reason}）…`)
  const startedAt = Date.now()
  const build = spawn(nodeExe, [viteBin, 'build'], {
    cwd: weaveRoot,
    stdio: 'inherit',
  })
  const code = await new Promise((resolve) => build.on('close', resolve))
  if (code !== 0) {
    console.error('[错误] 构建失败，应用不会启动。')
    process.exit(code ?? 1)
  }
  console.log(`[构建] 完成，用时 ${Date.now() - startedAt} ms`)
} else {
  console.log('[构建] 跳过：源码没有改动，dist 是最新的')
}

// detached + unref：这个脚本立刻退出，窗口留着。
// 必须清掉 ELECTRON_RUN_AS_NODE，否则 Electron 会以纯 Node 模式跑，
// require('electron') 拿到包路径而不是 API，main.cjs 第一行就崩。
const env = { ...process.env, WEAVE_SHOW: '1' }
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electronExe, [mainEntry], {
  cwd: weaveRoot,
  env,
  detached: true,
  stdio: 'ignore',
})
child.unref()

console.log(`[启动] Weave 已启动（pid ${child.pid}）`)
