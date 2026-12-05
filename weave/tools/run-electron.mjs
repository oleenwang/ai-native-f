// Launch Weave in Electron with the environment sanitised.
//
//   node tools/run-electron.mjs               # production: load dist/
//   WEAVE_DEV=1 node tools/run-electron.mjs   # development: load the Vite server
//
// Two environment traps this wrapper handles:
//   ELECTRON_RUN_AS_NODE=1  inherited from the DSH session makes electron.exe
//                           behave as plain Node, so `require('electron')`
//                           resolves to the npm shim and the app crashes.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from './env.mjs'

const electronExe = path.join(REPO_ROOT, 'weave', 'node_modules', 'electron', 'dist', 'electron.exe')
const main = path.join(REPO_ROOT, 'weave', 'electron', 'main.cjs')

if (!fs.existsSync(electronExe)) {
  console.error(`Electron 未安装：${electronExe}`)
  console.error('先运行：node tools/install-deps.mjs electron && node tools/install-electron.mjs')
  process.exit(1)
}
if (!fs.existsSync(main)) {
  console.error(`找不到主进程入口：${main}`)
  process.exit(1)
}

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_NO_ATTACH_CONSOLE

const args = [main, ...process.argv.slice(2)]
const child = spawn(electronExe, args, { cwd: path.join(REPO_ROOT, 'weave'), env, stdio: 'inherit' })

child.on('exit', (code) => process.exit(code ?? 0))
