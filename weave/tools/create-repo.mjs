// Create the ai-native-f repository on GitHub.
//
// The token arrives through GITHUB_TOKEN and is never written to disk or logged.

const token = process.env.GITHUB_TOKEN
if (!token) {
  console.error('GITHUB_TOKEN is not set')
  process.exit(1)
}

const API = 'https://api.github.com'

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'weave-repo-bootstrap',
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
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

const REPO = 'ai-native-f'

// 1. Validate the token and learn who we are.
const me = await api('/user')
if (!me.ok) {
  console.error(`token rejected (${me.status}): ${JSON.stringify(me.body)?.slice(0, 200)}`)
  process.exit(1)
}
const owner = me.body.login
console.log(`authenticated as ${owner}`)

// 2. Create the repo unless it already exists.
const created = await api('/user/repos', {
  method: 'POST',
  body: JSON.stringify({
    name: REPO,
    description:
      'AI-Native 文件管理器 × 内嵌浏览器 × DSH 助手 — 把文件和网站折叠成同一种工作对象',
    private: true,
    has_issues: true,
    has_wiki: false,
    has_projects: false,
    auto_init: false,
  }),
})

if (created.ok) {
  console.log(`created https://github.com/${created.body.full_name}`)
  console.log(`default branch: ${created.body.default_branch}`)
  process.exit(0)
}

if (created.status === 422) {
  // Already exists — report its state instead of failing.
  const existing = await api(`/repos/${owner}/${REPO}`)
  if (existing.ok) {
    console.log(`already exists: ${existing.body.html_url} (private=${existing.body.private})`)
    process.exit(0)
  }
}

console.error(`create failed (${created.status}): ${JSON.stringify(created.body)?.slice(0, 300)}`)
process.exit(1)
