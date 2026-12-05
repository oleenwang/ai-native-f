// Create the ai-native-f repository on GitHub and push the local repo to it.
//
//   node weave/tools/create-repo.mjs
//
// Reads GITHUB_TOKEN from .env (see .env.example) or the environment. The
// token is used as a one-shot credential header and never written to disk or
// to .git/config.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { loadEnv, REPO_ROOT } from './env.mjs'

const envInfo = loadEnv()
if (!envInfo.found) {
  console.warn(`提示：没有找到 ${envInfo.file}，将只使用环境变量。`)
}

const token = process.env.GITHUB_TOKEN
if (!token) {
  console.error('GITHUB_TOKEN 为空。')
  console.error(`把它填进 ${envInfo.file}（参考 .env.example），或临时设成环境变量。`)
  process.exit(1)
}

const workspaceRoot = REPO_ROOT
const gitExe =
  process.env.WEAVE_GIT ??
  path.join(workspaceRoot, '.tools', 'mingit', 'cmd', 'git.exe')

const REPO = process.env.GITHUB_REPO ?? 'ai-native-f'
const API = 'https://api.github.com'

function git(args, options = {}) {
  const result = spawnSync(gitExe, args, {
    cwd: workspaceRoot,
    encoding: 'utf8',
    stdio: options.capture === false ? 'inherit' : 'pipe',
    ...options,
  })
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  }
}

async function api(pathname, options = {}) {
  const response = await fetch(`${API}${pathname}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'weave-repo-bootstrap',
      ...(options.body ? { 'content-type': 'application/json' } : {}),
    },
  })
  const text = await response.text()
  let body
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: response.status, ok: response.ok, body }
}

async function main() {
  if (!fs.existsSync(gitExe)) {
    throw new Error(`git not found at ${gitExe}. Run tools/download-git.mjs first.`)
  }

  // 1. Who are we?
  const me = await api('/user')
  if (!me.ok) {
    throw new Error(`token rejected (${me.status}): ${JSON.stringify(me.body)?.slice(0, 200)}`)
  }
  const owner = me.body.login
  console.log(`authenticated as ${owner}`)

  // 2. Create the repo if needed.
  const created = await api('/user/repos', {
    method: 'POST',
    body: JSON.stringify({
      name: REPO,
      description: 'AI-Native 文件管理器 × 内嵌浏览器 × DSH 助手',
      private: true,
      has_issues: true,
      has_wiki: false,
      has_projects: false,
      auto_init: false,
    }),
  })

  let htmlUrl
  if (created.ok) {
    htmlUrl = created.body.html_url
    console.log(`created ${htmlUrl}`)
  } else if (created.status === 422) {
    const existing = await api(`/repos/${owner}/${REPO}`)
    if (!existing.ok) throw new Error(`repo exists but unreadable (${existing.status})`)
    htmlUrl = existing.body.html_url
    console.log(`repo already exists: ${htmlUrl}`)
  } else {
    throw new Error(`create failed (${created.status}): ${JSON.stringify(created.body)?.slice(0, 300)}`)
  }

  // 3. Wire the remote.
  const remoteUrl = `https://github.com/${owner}/${REPO}.git`
  const hasRemote = git(['remote', 'get-url', 'origin']).status === 0
  const setRemote = hasRemote ? git(['remote', 'set-url', 'origin', remoteUrl]) : git(['remote', 'add', 'origin', remoteUrl])
  if (setRemote.status !== 0) throw new Error(`remote setup failed: ${setRemote.stderr}`)
  console.log(`remote origin -> ${remoteUrl}`)

  // 4. Push. Authenticate per-invocation so the token never lands in .git/config.
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')
  const push = spawnSync(
    gitExe,
    ['-c', `http.extraHeader=Authorization: Basic ${basic}`, 'push', '-u', 'origin', 'main'],
    { cwd: workspaceRoot, stdio: 'inherit' },
  )
  if (push.status !== 0) throw new Error('push failed')

  console.log(`\npushed: ${htmlUrl}`)
}

main().catch((error) => {
  console.error('FAILED: ' + error.message)
  process.exit(1)
})
