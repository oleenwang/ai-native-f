// Push the current branch to GitHub using the token in .env.
//
//   node weave/tools/push.mjs              # push main
//   node weave/tools/push.mjs --branch x   # push a specific branch
//
// The token is used as a one-shot http.extraHeader, so it never lands in
// .git/config or the remote URL.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { loadEnv, REPO_ROOT } from './env.mjs'

const env = loadEnv()
if (!env.found) {
  console.error(`没有找到 ${env.file}。先复制 .env.example 为 .env 并填入 GITHUB_TOKEN。`)
  process.exit(1)
}

const token = process.env.GITHUB_TOKEN
if (!token) {
  console.error('GITHUB_TOKEN 为空。打开 .env 填入，或临时设成环境变量。')
  process.exit(1)
}

const gitExe =
  process.env.WEAVE_GIT ?? path.join(REPO_ROOT, '.tools', 'mingit', 'cmd', 'git.exe')
if (!fs.existsSync(gitExe)) {
  console.error(`找不到 git：${gitExe}`)
  process.exit(1)
}

const args = process.argv.slice(2)
const branchIndex = args.indexOf('--branch')
const branch =
  branchIndex >= 0 && args[branchIndex + 1]
    ? args[branchIndex + 1]
    : spawnSync(gitExe, ['branch', '--show-current'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim()

if (!branch) {
  console.error('无法确定当前分支。')
  process.exit(1)
}

const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')
const result = spawnSync(
  gitExe,
  ['-c', `http.extraHeader=Authorization: Basic ${basic}`, 'push', 'origin', branch],
  { cwd: REPO_ROOT, stdio: 'inherit' },
)

if (result.status === 0) {
  console.log(`\n已推送 ${branch} → origin（git 协议）`)
  process.exit(0)
}

// git-over-HTTPS is unreliable on some networks (connection reset / cannot
// reach port 443) even when ordinary HTTPS works. Fall back to the REST API,
// which moves the same objects without the git wire protocol.
console.error('\ngit 推送失败，改用 GitHub REST API 重试…')
const fallback = spawnSync(process.execPath, [path.join(import.meta.dirname, 'push-api.mjs')], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
  env: process.env,
})
if (fallback.status === 0) process.exit(0)

console.error('\n两条通道都失败了。常见原因：token 过期或被撤销、仓库不存在、没有 repo 权限。')
process.exit(fallback.status ?? 1)
