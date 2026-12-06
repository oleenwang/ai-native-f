// M8 自动更新内核验收：只跑纯 Node，不启动 Electron、不连真网也能出结论。
//
// 为什么要有这份脚本：更新检查是一条「失败也不能崩」的路径。GitHub 没 release、
// 机器断网、API 限流，全都必须折成可读的 ok:false，而不是让 Electron 弹一句
// Uncaught Exception。所以这里把 semver 边界、四种假 fetch 场景、超时中止，
// 再加上一次真实网络调用，各自独立断言；真实网络那项只要求「要么拿到结果、
// 要么拿到可读错误」，因为离线的机器也应该能跑绿这份验收。
//
//   node tools/verify-updater.mjs
//
// 退出码即结论：全过 0，有失败 1。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const updater = require('../electron/updater.cjs')

const results = []

// 假 fetch 的用例只测 semver 与错误折返，用固定的「旧版本」才稳定；
// 真实网络那条才用当前版本（它只断言「要么有结果、要么有可读错误」）。
const FIXTURE_CURRENT = '0.2.0'

// 当前版本从 package.json 读：写死的话每次升版本都要改测试。
const CURRENT_VERSION = JSON.parse(
  fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'),
).version

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

// --- 假 fetch 工具 ------------------------------------------------------

function jsonResponse(payload, status = 200) {
  const text = JSON.stringify(payload)
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => payload,
  }
}

function textResponse(text, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}

const releaseFixture = {
  tag_name: 'v0.3.0',
  name: 'Weave 0.3.0',
  body: '## 更新内容\n- 新增自动更新检查\n- 修复若干问题',
  published_at: '2026-12-01T08:00:00Z',
  html_url: 'https://github.com/oleenwang/ai-native-f/releases/tag/v0.3.0',
  assets: [
    { name: 'weave-0.3.0-win-x64.zip', browser_download_url: 'https://example.com/weave-0.3.0-win-x64.zip' },
    { name: 'weave-0.3.0-linux-x64.tar.gz', browser_download_url: 'https://example.com/weave-0.3.0-linux-x64.tar.gz' },
  ],
}

// --- semver 解析 -------------------------------------------------------

const zero = updater.parseVersion('0.2.0')
check(
  'parseVersion("0.2.0") → {0,2,0,null}',
  zero && zero.major === 0 && zero.minor === 2 && zero.patch === 0 && zero.prerelease === null,
  JSON.stringify(zero),
)

const withV = updater.parseVersion('v0.2.0')
check(
  'parseVersion("v0.2.0") 与 0.2.0 等价（v 前缀被吃掉）',
  withV && zero && updater.compareVersions(withV, zero) === 0,
  JSON.stringify(withV),
)

const beta = updater.parseVersion('1.0.0-beta.1')
check(
  'parseVersion("1.0.0-beta.1").prerelease === "beta.1"',
  beta && beta.major === 1 && beta.minor === 0 && beta.patch === 0 && beta.prerelease === 'beta.1',
  JSON.stringify(beta),
)

const build = updater.parseVersion('1.0.0-rc.1+build.5')
check(
  'parseVersion 忽略构建元数据，保留预发布段 rc.1',
  build && build.prerelease === 'rc.1' && build.major === 1,
  JSON.stringify(build),
)

check(
  'parseVersion 对残缺/垃圾输入返回 null（1.0 / foo / 空串 / 非字符串）',
  updater.parseVersion('1.0') === null &&
    updater.parseVersion('foo') === null &&
    updater.parseVersion('') === null &&
    updater.parseVersion(undefined) === null &&
    updater.parseVersion(123) === null,
)

// --- semver 比较 -------------------------------------------------------

const compareCases = [
  ['1.0.0 > 0.9.9', updater.compareVersions('1.0.0', '0.9.9') === 1],
  ['v0.2.0 == 0.2.0', updater.compareVersions('v0.2.0', '0.2.0') === 0],
  ['0.9.9 < 1.0.0', updater.compareVersions('0.9.9', '1.0.0') === -1],
  ['1.2.3 == 1.2.3', updater.compareVersions('1.2.3', '1.2.3') === 0],
  ['1.0.0-beta.1 < 1.0.0（预发布低于同号正式版）', updater.compareVersions('1.0.0-beta.1', '1.0.0') === -1],
  ['1.0.0-beta.2 > 1.0.0-beta.1（数字段按数值比）', updater.compareVersions('1.0.0-beta.2', '1.0.0-beta.1') === 1],
  ['1.0.0-alpha < 1.0.0-beta（字母段按字典序）', updater.compareVersions('1.0.0-alpha', '1.0.0-beta') === -1],
  ['1.0.0-2 < 1.0.0-alpha（数字段排在字母段前）', updater.compareVersions('1.0.0-2', '1.0.0-alpha') === -1],
  ['1.0.0-alpha < 1.0.0-alpha.1（段数少的更小）', updater.compareVersions('1.0.0-alpha', '1.0.0-alpha.1') === -1],
  ['1.0.0+build.1 == 1.0.0+build.2（构建元数据不参与比较）', updater.compareVersions('1.0.0+build.1', '1.0.0+build.2') === 0],
  ['0.2.0 < 0.10.0（minor 按数值而非字典序）', updater.compareVersions('0.2.0', '0.10.0') === -1],
]
for (const [name, ok] of compareCases) check(name, ok)

let threwOnInvalid = false
try {
  updater.compareVersions('not-a-version', '1.0.0')
} catch (error) {
  threwOnInvalid = error instanceof TypeError
}
check('compareVersions 对垃圾版本号抛 TypeError（调用方的 bug 不静默吞掉）', threwOnInvalid)

// --- 模块边界 ----------------------------------------------------------

const source = fs.readFileSync(path.join(here, '..', 'electron', 'updater.cjs'), 'utf8')
// 注释里提到 require('electron') 不算数，只查真正的代码行。
const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
check(
  'updater.cjs 不 require("electron")（所以能脱离 Electron 跑）',
  !/require\(\s*['"]electron['"]\s*\)/.test(codeOnly),
)
check(
  'updater.cjs 导出 parseVersion / compareVersions / checkForUpdate',
  typeof updater.parseVersion === 'function' &&
    typeof updater.compareVersions === 'function' &&
    typeof updater.checkForUpdate === 'function',
)

// --- 假 fetch：有更新 / 无更新 / 404 / 网络异常 ------------------------

const calls = []
const fetchRelease = async (url, init) => {
  calls.push({ url, headers: init?.headers, hasSignal: Boolean(init?.signal) })
  return jsonResponse(releaseFixture)
}

const updateResult = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: FIXTURE_CURRENT,
  fetchImpl: fetchRelease,
})
check(
  '有更新：0.2.0 → v0.3.0 时 ok:true / hasUpdate:true',
  updateResult.ok === true && updateResult.hasUpdate === true,
  JSON.stringify(updateResult),
)
check(
  '有更新：current/latest 规范化（去掉 v 前缀）',
  updateResult.current === '0.2.0' && updateResult.latest === '0.3.0',
  `current=${updateResult.current} latest=${updateResult.latest}`,
)
check(
  '有更新：带上 name / notes / publishedAt',
  updateResult.name === 'Weave 0.3.0' &&
    typeof updateResult.notes === 'string' &&
    updateResult.notes.includes('自动更新') &&
    updateResult.publishedAt === '2026-12-01T08:00:00Z',
)
check(
  '有更新：downloadUrl 选中 Windows 便携包而不是 linux 包',
  updateResult.downloadUrl === 'https://example.com/weave-0.3.0-win-x64.zip',
  String(updateResult.downloadUrl),
)
check(
  '请求打到 /repos/{owner}/{repo}/releases/latest，带 Accept 与 User-Agent',
  calls.length === 1 &&
    calls[0].url === 'https://api.github.com/repos/oleenwang/ai-native-f/releases/latest' &&
    calls[0].headers?.Accept === 'application/vnd.github+json' &&
    typeof calls[0].headers?.['User-Agent'] === 'string',
  calls[0]?.url ?? '没有发出请求',
)
check('请求带 AbortSignal（超时靠 AbortController）', calls[0]?.hasSignal === true)

const noUpdate = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: 'v0.3.0',
  fetchImpl: async () => jsonResponse(releaseFixture),
})
check(
  '无更新：当前已是 v0.3.0 时 ok:true / hasUpdate:false',
  noUpdate.ok === true && noUpdate.hasUpdate === false,
  JSON.stringify(noUpdate),
)

const prereleaseOnly = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: '1.0.0',
  fetchImpl: async () => jsonResponse({ ...releaseFixture, tag_name: 'v1.0.0-beta.1' }),
})
check(
  '无更新：latest 是 1.0.0-beta.1、当前 1.0.0 推导不出更新（预发布低于正式版）',
  prereleaseOnly.ok === true && prereleaseOnly.hasUpdate === false,
  `latest=${prereleaseOnly.latest} hasUpdate=${prereleaseOnly.hasUpdate}`,
)

const notFound = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: FIXTURE_CURRENT,
  fetchImpl: async () => textResponse('{"message":"Not Found"}', 404),
})
check(
  '404：ok:false 且 error 可读，不抛',
  notFound.ok === false && typeof notFound.error === 'string' && notFound.error.includes('404'),
  String(notFound.error),
)
check('404：失败结果也有完整形状（current/hasUpdate）', notFound.current === FIXTURE_CURRENT && notFound.hasUpdate === false)

const offline = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: FIXTURE_CURRENT,
  fetchImpl: async () => {
    throw new Error('getaddrinfo ENOTFOUND api.github.com')
  },
})
check(
  '网络异常：ok:false 且 error 含「网络请求失败」，不抛',
  offline.ok === false && typeof offline.error === 'string' && offline.error.includes('网络请求失败') && offline.error.includes('ENOTFOUND'),
  String(offline.error),
)

const limited = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: FIXTURE_CURRENT,
  fetchImpl: async () => textResponse('{"message":"API rate limit exceeded"}', 403),
})
check(
  '403 限流：ok:false，error 同时带上状态码和 GitHub 的 message',
  limited.ok === false && limited.error.includes('403') && limited.error.includes('rate limit exceeded'),
  String(limited.error),
)

// --- 超时中止 ----------------------------------------------------------

const startedAt = Date.now()
const timedOut = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: CURRENT_VERSION,
  timeoutMs: 80,
  fetchImpl: (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const error = new Error('The operation was aborted')
        error.name = 'AbortError'
        reject(error)
      })
    }),
})
const timeoutElapsed = Date.now() - startedAt
check(
  '超时：80ms 后 AbortController 中止，ok:false 且 error 可读',
  timedOut.ok === false && typeof timedOut.error === 'string' && timedOut.error.includes('超时'),
  `elapsed=${timeoutElapsed}ms error=${timedOut.error}`,
)
check('超时：没有拖到默认 5s（80ms 场景 < 1500ms 返回）', timeoutElapsed < 1500, `${timeoutElapsed}ms`)

// --- 其它防御 ----------------------------------------------------------

const badCurrent = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: 'latest',
  fetchImpl: async () => jsonResponse(releaseFixture),
})
check(
  '当前版本号解析不了：ok:false + 可读 error，不发请求也不抛',
  badCurrent.ok === false && typeof badCurrent.error === 'string' && badCurrent.error.includes('无法解析'),
  String(badCurrent.error),
)

const badRelease = await updater.checkForUpdate({
  owner: 'oleenwang',
  repo: 'ai-native-f',
  currentVersion: FIXTURE_CURRENT,
  fetchImpl: async () => jsonResponse({ name: '没有 tag 的 release' }),
})
check(
  'release 缺 tag_name：ok:false + 可读 error，不抛',
  badRelease.ok === false && badRelease.error.includes('tag_name'),
  String(badRelease.error),
)

// --- 真实网络 ----------------------------------------------------------
// 这台机器 git 协议不通但 HTTPS API 可用；别的环境可能整台离线。
// 所以只断言「不会抛、并且失败时有可读 error」，不断言一定有 release。

const realStartedAt = Date.now()
let real = null
let realThrew = null
try {
  real = await updater.checkForUpdate({
    owner: 'oleenwang',
    repo: 'ai-native-f',
    currentVersion: CURRENT_VERSION,
    timeoutMs: 5000,
  })
} catch (error) {
  realThrew = error
}
const realElapsed = Date.now() - realStartedAt

check(
  '真实网络：checkForUpdate 不抛（离线/限流也只返回对象）',
  realThrew === null && real && typeof real === 'object',
  realThrew ? String(realThrew.message ?? realThrew) : `${realElapsed}ms`,
)
check(
  '真实网络：要么 ok:true 且 latest 可解析，要么 ok:false 且 error 可读',
  Boolean(
    real &&
      (real.ok === true
        ? typeof real.latest === 'string' && updater.parseVersion(real.latest) !== null && typeof real.hasUpdate === 'boolean'
        : real.ok === false && typeof real.error === 'string' && real.error.length > 0),
  ),
  real ? JSON.stringify(real) : '没有结果',
)

if (real && real.ok === true) {
  console.log(
    `\n真实网络结果: 有 release  -- latest=${real.latest} hasUpdate=${real.hasUpdate} name=${JSON.stringify(real.name)} publishedAt=${real.publishedAt}`,
  )
} else if (real) {
  console.log(`\n真实网络结果: 查不到（可接受）-- ${real.error}`)
}

// --- 真实网络：带 token（私有仓库的成功路径）------------------------------
// 仓库是私有的，未认证请求一律 404，所以上面那项只能断言"不抛 + 错误可读"。
// 这里再用 .env 里的 token 走一遍成功路径，证明 release 真的能被读到。
// 没有 .env 或没有 token 时跳过，不让离线环境因此变红。

let token = process.env.GITHUB_TOKEN ?? ''
if (!token) {
  try {
    const envPath = new URL('../../.env', import.meta.url)
    const raw = fs.readFileSync(envPath, 'utf8')
    const match = raw.match(/^GITHUB_TOKEN=(.+)$/m)
    if (match) token = match[1].trim()
  } catch {
    /* 没有 .env 就用匿名，走上面的分支 */
  }
}

if (token) {
  const authedStartedAt = Date.now()
  let authed = null
  let authedThrew = null
  try {
    authed = await updater.checkForUpdate({
      owner: 'oleenwang',
      repo: 'ai-native-f',
      currentVersion: CURRENT_VERSION,
      token,
      timeoutMs: 8000,
    })
  } catch (error) {
    authedThrew = error
  }
  const authedElapsed = Date.now() - authedStartedAt

  check(
    '带 token：能读到私有仓库的 release',
    authedThrew === null && authed?.ok === true && typeof authed.latest === 'string',
    authedThrew ? String(authedThrew.message ?? authedThrew) : JSON.stringify(authed)?.slice(0, 160),
  )
  check(
    '带 token：同版本时 hasUpdate 为 false',
    authed?.ok === true && authed.hasUpdate === false,
    `current=${authed?.current} latest=${authed?.latest} hasUpdate=${authed?.hasUpdate}`,
  )
  if (authed?.ok) {
    console.log(
      `\n带 token 结果: latest=${authed.latest} hasUpdate=${authed.hasUpdate} name=${JSON.stringify(authed.name)} (${authedElapsed}ms)`,
    )
  }
} else {
  console.log('\n跳过「带 token」项：没有 GITHUB_TOKEN（.env 里也没有）')
}


// --- 汇总 --------------------------------------------------------------

const passed = results.filter((result) => result.ok).length
const failed = results.filter((result) => !result.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${passed}/${results.length} updater checks passed`)
process.exit(passed === results.length ? 0 : 1)
