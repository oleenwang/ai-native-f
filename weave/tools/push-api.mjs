// Push commits through the GitHub REST API instead of the git protocol.
//
// Why this exists: on some networks the git-over-HTTPS transport gets reset or
// cannot open port 443 reliably, while plain HTTPS requests from Node succeed.
// The REST API moves the same objects (blobs → tree → commit → ref) without
// speaking the git wire protocol, so it still lands the work.
//
//   node weave/tools/push-api.mjs
//
// Reads GITHUB_TOKEN from .env. Uses the local repo as the source of truth and
// pushes the delta between origin/main and HEAD.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { loadEnv, REPO_ROOT } from './env.mjs'

const env = loadEnv()
const token = process.env.GITHUB_TOKEN
if (!token) {
  console.error(`GITHUB_TOKEN 为空。填进 ${env.file}`)
  process.exit(1)
}

const gitExe = process.env.WEAVE_GIT ?? path.join(REPO_ROOT, '.tools', 'mingit', 'cmd', 'git.exe')
const API = 'https://api.github.com'


/**
 * 把 `git diff --name-status -z` 的输出转成 "STATUS\tpath" 行。
 *
 * -z 的格式是字段之间用 NUL 分隔：`M\0path\0`，重命名是 `R100\0from\0to\0`。
 * 不用 -z 的话中文路径会被转义成 C 风格八进制串，后面按路径读文件必然失败。
 */
function parseNameStatusZ(raw) {
  const fields = raw.split('\0')
  const lines = []
  for (let index = 0; index < fields.length; index += 1) {
    const status = fields[index]
    if (!status) continue
    if (status.startsWith('R') || status.startsWith('C')) {
      const from = fields[index + 1]
      const to = fields[index + 2]
      index += 2
      if (from && to) lines.push(`${status}\t${from}\t${to}`)
      continue
    }
    const filePath = fields[index + 1]
    index += 1
    if (filePath) lines.push(`${status}\t${filePath}`)
  }
  return lines
}
function git(args, options = {}) {
  return execFileSync(gitExe, args, { cwd: REPO_ROOT, encoding: 'utf8', ...options }).trim()
}

/**
 * 调 GitHub REST API。
 *
 * 这个网络不稳：同一个会话里会交替出现 502、`fetch failed`、以及整段断网。
 * 一次失败就把整次推送丢掉太脆，所以对**网络层错误**和 5xx 重试；
 * 4xx 是请求本身的问题，重试没有意义，直接抛。
 */
async function api(pathname, options = {}) {
  const attempts = options.retries ?? 4
  let lastError = null

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${API}${pathname}`, {
        ...options,
        signal: AbortSignal.timeout(options.timeoutMs ?? 60000),
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'weave-push-api',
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
      if (!response.ok) {
        // 5xx 值得再试；4xx 重试只会得到同样的答案。
        if (response.status >= 500 && attempt < attempts - 1) {
          lastError = new Error(`${options.method ?? 'GET'} ${pathname} -> ${response.status}`)
          console.warn(`  ${lastError.message}，${500 * (attempt + 1)}ms 后重试…`)
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)))
          continue
        }
        throw new Error(
          `${options.method ?? 'GET'} ${pathname} -> ${response.status} ${JSON.stringify(body)?.slice(0, 300)}`,
        )
      }
      return body
    } catch (error) {
      // fetch 抛出的网络层错误（DNS/TLS/连接被重置/超时）重试；上面已经抛出的
      // HTTP 错误直接向上传。
      const message = String(error?.message ?? error)
      if (message.includes('->')) throw error
      lastError = error
      if (attempt < attempts - 1) {
        console.warn(`  网络错误（${message}），${800 * (attempt + 1)}ms 后重试…`)
        await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)))
        continue
      }
    }
  }

  throw lastError ?? new Error(`请求失败：${pathname}`)
}

function splitRepo() {
  let remote
  try {
    remote = git(['remote', 'get-url', 'origin'])
  } catch {
    throw new Error('没有 origin 远端')
  }
  const match = /github\.com[/:]([^/]+)\/([^/.]+?)(?:\.git)?$/.exec(remote)
  if (!match) throw new Error(`无法从 origin 解析 owner/repo：${remote}`)
  return { owner: match[1], repo: match[2] }
}

async function main() {
  const { owner, repo } = splitRepo()
  console.log(`repo: ${owner}/${repo}`)

  // This tool uploads file contents from disk but builds the tree from git's
  // view of the delta. With uncommitted changes the two disagree, and the push
  // would silently publish work-in-progress while claiming to push HEAD.
  // Refuse instead.
  const dirty = git(['status', '--porcelain'])
  if (dirty) {
    console.error('工作区有未提交的改动，push-api 会推送与 HEAD 不一致的内容，已中止。')
    console.error('先提交（git add -A && git commit），再重试。')
    console.error('---')
    console.error(dirty.split('\n').slice(0, 10).join('\n'))
    process.exit(1)
  }

  const branch = git(['branch', '--show-current']) || 'main'
  const headSha = git(['rev-parse', 'HEAD'])

  // Where the remote currently points.
  let baseSha
  try {
    baseSha = (await api(`/repos/${owner}/${repo}/git/ref/heads/${branch}`)).object.sha
  } catch (error) {
    if (!/404/.test(error.message)) throw error
    baseSha = null
  }

  if (baseSha === headSha) {
    console.log('远端已是最新，无需推送')
    return
  }

  // Files that differ between the remote base and HEAD.
  //
  // Fast path: a normal `git diff` delta, but only when the base commit exists
  // locally. After a previous API push the base was created server-side and is
  // absent here, so fall back to uploading the whole tracked file set. GitHub
  // dedups identical blobs by SHA, so the full path is safe and idempotent —
  // it just costs one request per file.
  //
  // 所有 git 调用都带 -z：不带的话非 ASCII 路径会被转义成
  // "weave/\345\220\257\345\212\250.cmd"，拿它去读文件读不到，文件就被静默跳过。
  const range = baseSha ? `${baseSha}..${headSha}` : headSha
  let nameStatus = []
  let baseKnownLocally = false
  if (baseSha) {
    try {
      git(['cat-file', '-e', `${baseSha}^{commit}`])
      baseKnownLocally = true
      nameStatus = parseNameStatusZ(git(['diff', '--name-status', '-z', range]))
    } catch {
      baseKnownLocally = false
    }
  } else {
    nameStatus = parseNameStatusZ(git(['diff', '--name-status', '-z', '--root', headSha]))
  }

  let fullUpload = !baseKnownLocally && Boolean(baseSha)
  if (fullUpload) {
    const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean)
    console.log(`远端基线不在本地，改为整树上传 ${tracked.length} 个文件`)
    nameStatus = tracked.map((filePath) => `M\t${filePath}`)
  } else {
    console.log(`变更 ${nameStatus.length} 个文件`)
  }

  if (!nameStatus.length) {
    console.log('没有文件差异')
    return
  }

  // Resolve the base tree so the delta path is a delta, not a full re-upload.
  let baseTree
  if (baseSha && baseKnownLocally) {
    const baseCommit = await api(`/repos/${owner}/${repo}/git/commits/${baseSha}`)
    baseTree = baseCommit.tree.sha
  }

  const entries = []
  for (const line of nameStatus) {
    const [status, ...rest] = line.split('\t')
    const filePath = rest.join('\t')
    const absolute = path.join(REPO_ROOT, filePath)

    if (status === 'D') {
      entries.push({ path: filePath, mode: '100644', type: 'blob', sha: null })
      continue
    }

    // Renames come as R100 old new: treat as delete + add.
    if (status.startsWith('R')) {
      const [from, to] = rest
      entries.push({ path: from, mode: '100644', type: 'blob', sha: null })
      const content = fs.readFileSync(path.join(REPO_ROOT, to))
      const blob = await api(`/repos/${owner}/${repo}/git/blobs`, {
        method: 'POST',
        body: JSON.stringify({ content: content.toString('base64'), encoding: 'base64' }),
      })
      entries.push({ path: to, mode: '100644', type: 'blob', sha: blob.sha })
      continue
    }

    if (!fs.existsSync(absolute)) continue
    const content = fs.readFileSync(absolute)
    const blob = await api(`/repos/${owner}/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: content.toString('base64'), encoding: 'base64' }),
    })
    entries.push({ path: filePath, mode: '100644', type: 'blob', sha: blob.sha })
    // A full upload is quiet; a delta is worth listing.
    if (!fullUpload) console.log(`  ${status} ${filePath}`)
  }
  if (fullUpload) console.log(`  已上传 ${entries.length} 个 blob`)

  const tree = await api(`/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ ...(baseTree ? { base_tree: baseTree } : {}), tree: entries }),
  })
  console.log(`tree: ${tree.sha}`)

  // Compose the message from the local commits being pushed. When the remote
  // base is unknown locally there is no usable range, so use the newest commit.
  let message
  try {
    message =
      baseSha && baseKnownLocally
        ? git(['log', '--format=%s%n%n%b', range])
        : git(['log', '-1', '--format=%s%n%n%b', headSha])
  } catch {
    message = ''
  }
  message = (message || 'Update from Weave').slice(0, 60000)

  const commit = await api(`/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message,
      tree: tree.sha,
      ...(baseSha ? { parents: [baseSha] } : {}),
    }),
  })
  console.log(`commit: ${commit.sha.slice(0, 7)}`)

  if (baseSha) {
    await api(`/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: false }),
    })
  } else {
    await api(`/repos/${owner}/${repo}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
    })
  }

  // Keep the local remote-tracking ref honest so status stops saying "ahead".
  // This only works when the commit object exists locally (i.e. a real fetch
  // happened); after an API-only push it does not, which is why the content
  // check below matters.
  try {
    git(['update-ref', `refs/remotes/origin/${branch}`, commit.sha])
  } catch {
    /* best effort — the object lives only on the server */
  }

  // Content-level verification: the commit we just created should carry the
  // exact tree of local HEAD. That is a stronger statement than "refs match".
  const localTree = git(['rev-parse', `${headSha}^{tree}`])
  const remoteCommit = await api(`/repos/${owner}/${repo}/git/commits/${commit.sha}`)
  const inSync = remoteCommit.tree.sha === localTree

  console.log(`\n已通过 API 推送 ${branch} -> ${commit.sha.slice(0, 7)}`)
  console.log(`  本地 HEAD tree  : ${localTree}`)
  console.log(`  远端 commit tree: ${remoteCommit.tree.sha}`)
  console.log(`  内容一致性      : ${inSync ? 'OK（本地与远端文件完全一致）' : '不一致，请检查'}`)
  if (!inSync) process.exit(1)
}

main().catch((error) => {
  console.error('FAILED: ' + error.message)
  process.exit(1)
})
