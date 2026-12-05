// 自动更新内核（M8）。
//
// 这一层只做「问」：GitHub Releases 上最新版本是多少，跟当前版本比有没有更新。
// 便携版没有安装器，所以这里刻意不下载、不替换、不重启——自动更新最容易出事
// 的部分全都留给上层决定，这层只把事实和可读错误交出去。
//
// 纯 Node：不 require('electron')，所以 tools/verify-updater.mjs 可以直接在
// 命令行里跑，不需要起 Electron 进程。网络请求走全局 fetch（Node 18+），
// 也允许注入 fetchImpl，测试里才不需要真连 GitHub。
//
// GitHub 的 latest 接口很老实：没发过 release 就是 404，限流是 403/429。
// 这些都当成「查不到」而不是异常——更新检查失败永远不该让应用弹崩溃框。

const DEFAULT_TIMEOUT_MS = 5000
const USER_AGENT = 'weave-updater'
const API_BASE = 'https://api.github.com'

// semver 的正式版本部分：major.minor.patch，允许前缀 v/V，允许预发布与构建。
// 构建元数据（+build.5）不参与比较，这里解析后直接丢掉。
const VERSION_PATTERN = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * 解析版本号。
 *
 * 接受 `0.2.0`、`v0.2.0`、`1.0.0-beta.1`、`1.0.0-rc.1+build.5`；
 * 解析不了返回 null，而不是抛错——调用方多半只想跳过这条版本号。
 *
 * @param {unknown} text
 * @returns {{ major: number, minor: number, patch: number, prerelease: string | null } | null}
 */
function parseVersion(text) {
  if (typeof text !== 'string') return null
  const match = VERSION_PATTERN.exec(text.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  }
}

/** 规范成不带 v 前缀、不带构建元数据的字符串；解析不了返回 null。 */
function normalizeVersion(text) {
  const parsed = parseVersion(text)
  if (!parsed) return null
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`
  return parsed.prerelease ? `${base}-${parsed.prerelease}` : base
}

/** 字符串或已解析对象都接受；对象只认 major/minor/patch 三个数字字段。 */
function toParsed(value) {
  if (value && typeof value === 'object' && typeof value.major === 'number') return value
  return parseVersion(value)
}

/**
 * 比较预发布段。
 *
 * 规则照 semver：按点分段逐段比；数字段按数值比、数字段小于字母段、
 * 字母段按 ASCII 字典序；都相等时段数少的更小（1.0.0-alpha < 1.0.0-alpha.1）。
 */
function comparePrerelease(leftParts, rightParts) {
  const length = Math.max(leftParts.length, rightParts.length)
  for (let index = 0; index < length; index += 1) {
    if (index >= leftParts.length) return -1
    if (index >= rightParts.length) return 1
    const left = leftParts[index]
    const right = rightParts[index]
    if (left === right) continue
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) {
      return Number(left) < Number(right) ? -1 : 1
    }
    // 数字标识符永远排在字母标识符前面（semver 2.0.0 §11.4.3）。
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    return left < right ? -1 : 1
  }
  return 0
}

/**
 * 比较两个版本号，返回 -1 / 0 / 1。
 *
 * 同号预发布版低于正式版：1.0.0-beta.1 < 1.0.0。
 * 传进来解析不了的版本号会抛 TypeError——这是调用方的 bug，不该静默返回 0。
 *
 * @param {string | { major: number, minor: number, patch: number, prerelease?: string | null }} a
 * @param {string | { major: number, minor: number, patch: number, prerelease?: string | null }} b
 * @returns {-1 | 0 | 1}
 */
function compareVersions(a, b) {
  const left = toParsed(a)
  const right = toParsed(b)
  if (!left) throw new TypeError(`无法解析版本号：${JSON.stringify(a)}`)
  if (!right) throw new TypeError(`无法解析版本号：${JSON.stringify(b)}`)

  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }

  const leftPre = left.prerelease
  const rightPre = right.prerelease
  if (leftPre && rightPre) return comparePrerelease(leftPre.split('.'), rightPre.split('.'))
  if (leftPre) return -1
  if (rightPre) return 1
  return 0
}

/** 从 release.assets 里挑一个最像 Windows 便携包的下载地址，没有就退回 release 页。 */
function pickDownloadUrl(release) {
  const assets = Array.isArray(release.assets)
    ? release.assets.filter((asset) => asset && typeof asset.browser_download_url === 'string')
    : []
  const name = (asset) => (typeof asset.name === 'string' ? asset.name : '')
  const pick =
    assets.find((asset) => /\.zip$/i.test(name(asset)) && /win/i.test(name(asset))) ||
    assets.find((asset) => /win/i.test(name(asset))) ||
    assets.find((asset) => /\.(zip|7z|exe)$/i.test(name(asset))) ||
    assets[0]
  if (pick) return pick.browser_download_url
  return typeof release.html_url === 'string' && release.html_url ? release.html_url : null
}

/**
 * Build request headers.
 *
 * @param {string} [explicitToken] token supplied by the caller. The packaged app
 *   has no useful environment, so a token read from settings has to be passed in
 *   rather than picked up from `process.env`.
 */
function buildHeaders(explicitToken) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  // 有 token 就用（私有仓库必需、限流额度也高很多）；没有也能查公开仓库。
  const token =
    explicitToken ||
    process.env.WEAVE_GITHUB_TOKEN ||
    process.env.GITHUB_TOKEN ||
    process.env.GH_TOKEN
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

function errorMessage(error) {
  if (!error) return '未知错误'
  return typeof error.message === 'string' && error.message ? error.message : String(error)
}

/** 失败的统一形状：ok:false + 可读 error，绝不抛。 */
function failure(error, extra = {}) {
  return {
    ok: false,
    current: extra.current ?? '',
    latest: extra.latest ?? null,
    hasUpdate: false,
    error,
  }
}

/** 尽量读出响应体；注入的 fetchImpl 可能只实现 text() 或 json() 其中一个。 */
async function readResponseText(response) {
  if (response && typeof response.text === 'function') return await response.text()
  if (response && typeof response.json === 'function') return JSON.stringify(await response.json())
  return ''
}

/** 从 GitHub 的错误 JSON 里抠出 message，塞进可读错误里。 */
function extractApiMessage(body) {
  try {
    const parsed = JSON.parse(body)
    if (parsed && typeof parsed.message === 'string' && parsed.message) return parsed.message
  } catch {
    // 不是 JSON 就算了，正文可能是 HTML 或空。
  }
  return ''
}

/**
 * 查询 GitHub Releases 上的最新版本。
 *
 * 永远 resolve，不 reject：网络不通、仓库没有 release、被限流都折成
 * `{ ok:false, error }`，调用方只看 ok 决定要不要提示用户。
 *
 * @param {{
 *   owner: string,
 *   repo: string,
 *   currentVersion: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<{
 *   ok: boolean,
 *   current: string,
 *   latest: string | null,
 *   hasUpdate: boolean,
 *   name?: string,
 *   notes?: string,
 *   downloadUrl?: string | null,
 *   publishedAt?: string | null,
 *   error?: string,
 * }>}
 */
async function checkForUpdate(options = {}) {
  const { owner, repo, currentVersion } = options
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  const current = normalizeVersion(currentVersion)

  if (typeof owner !== 'string' || !owner || typeof repo !== 'string' || !repo) {
    return failure('缺少 owner/repo，无法查询 GitHub Releases', { current: current ?? '' })
  }
  if (!current) {
    return failure(`当前版本号无法解析：${JSON.stringify(currentVersion)}`, { current: '' })
  }
  if (typeof fetchImpl !== 'function') {
    return failure('当前运行环境没有可用的 fetch，无法检查更新', { current })
  }

  const url = `${API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(url, { headers: buildHeaders(options.token), signal: controller.signal })
  } catch (error) {
    const aborted = controller.signal.aborted || (error && error.name === 'AbortError')
    return failure(
      aborted ? `请求 GitHub 超时（${timeoutMs}ms）` : `网络请求失败：${errorMessage(error)}`,
      { current },
    )
  } finally {
    clearTimeout(timer)
  }

  const status = Number(response && response.status)
  const httpOk =
    (response && response.ok === true) ||
    (response && response.ok === undefined && status >= 200 && status < 300)

  let body = ''
  try {
    body = await readResponseText(response)
  } catch (error) {
    return failure(`读取 GitHub 响应失败：${errorMessage(error)}`, { current })
  }

  if (status === 404) {
    return failure('GitHub 上找不到该仓库的 latest release（HTTP 404），可能还没发布过正式版本', { current })
  }
  if (status === 403 || status === 429) {
    const detail = extractApiMessage(body)
    return failure(`GitHub API 限流或拒绝访问（HTTP ${status}）${detail ? `：${detail}` : ''}`, { current })
  }
  if (!httpOk) {
    return failure(`GitHub API 返回 HTTP ${Number.isFinite(status) ? status : '未知'}`, { current })
  }

  let release
  try {
    release = JSON.parse(body)
  } catch {
    return failure('GitHub 返回的内容不是合法 JSON', { current })
  }

  const tag = release && typeof release.tag_name === 'string' ? release.tag_name : null
  if (!tag) return failure('GitHub release 缺少 tag_name', { current })

  const latest = normalizeVersion(tag)
  if (!latest) return failure(`GitHub release 的 tag 不是可解析的版本号：${JSON.stringify(tag)}`, { current })

  return {
    ok: true,
    current,
    latest,
    hasUpdate: compareVersions(latest, current) > 0,
    name: typeof release.name === 'string' && release.name ? release.name : tag,
    notes: typeof release.body === 'string' ? release.body : '',
    downloadUrl: pickDownloadUrl(release),
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
  }
}

module.exports = { parseVersion, compareVersions, checkForUpdate, DEFAULT_TIMEOUT_MS }
