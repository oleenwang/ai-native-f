// 授权模型验收。
//
// 分两段：
//   1) 纯函数：grantMatches / isInside / sanitizeGrants 这些决定了"授权到底
//      覆不覆盖某个动作"，写错一个字就是越权，必须单独测。
//   2) UI：确认卡上真的能选「这个文件夹 · 30 分钟」，选完授权出现在设置页，
//      撤销后消失。
//
// TypeScript 不能直接 import，所以先用 esbuild 把它编成临时 .mjs 再动态引入。

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const nodeExe = process.execPath
const results = []

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

/** 把 TS 源编成一个可 import 的临时模块。 */
function compile(source, outName) {
  const outFile = path.join(here, `.grants-${outName}.mjs`)
  execFileSync(
    nodeExe,
    [
      path.join(weaveRoot, 'node_modules', 'esbuild', 'bin', 'esbuild'),
      path.join(weaveRoot, source),
      '--bundle',
      '--format=esm',
      '--platform=neutral',
      `--outfile=${outFile}`,
      '--log-level=error',
    ],
    { cwd: weaveRoot, stdio: 'inherit' },
  )
  return outFile
}

const grantsModulePath = compile('src/core/grants.ts', 'model')
const grants = await import(pathToFileURL(grantsModulePath).href)
fs.rmSync(grantsModulePath, { force: true })

// ---- 1. 路径归一 ----------------------------------------------------------

check(
  '路径归一：反斜杠与大小写不影响匹配',
  grants.normalizePath('D:\\Work\\ProjectA\\') === grants.normalizePath('d:/work/projecta'),
  `${grants.normalizePath('D:\\Work\\ProjectA\\')} vs ${grants.normalizePath('d:/work/projecta')}`,
)

check(
  'isInside：子目录算在内',
  grants.isInside('D:\\work\\projectA\\sub\\a.md', 'D:\\work\\projectA'),
)

check(
  'isInside：目录自身算在内',
  grants.isInside('D:\\work\\projectA', 'D:\\work\\projectA'),
)

check(
  'isInside：前缀相同的兄弟目录不算在内',
  grants.isInside('D:\\work\\projectAB\\a.md', 'D:\\work\\projectA') === false,
  'projectAB 不能被 projectA 的授权覆盖',
)

check(
  'isInside：上级目录不算在内',
  grants.isInside('D:\\work\\a.md', 'D:\\work\\projectA') === false,
)

// ---- 2. 授权匹配 ----------------------------------------------------------

const now = 1_700_000_000_000

const folderGrant = {
  id: 'g1',
  group: 'files',
  scope: 'folder',
  folder: 'D:\\work\\projectA',
  expiresAt: now + 60_000,
  createdAt: now,
}

check(
  '目录授权覆盖该目录下的文件',
  grants.grantMatches(folderGrant, 'files', 'D:\\work\\projectA\\a.md', now),
)

check(
  '目录授权不覆盖别的目录',
  grants.grantMatches(folderGrant, 'files', 'D:\\work\\projectB\\a.md', now) === false,
)

check(
  '目录授权不覆盖别的分组',
  grants.grantMatches(folderGrant, 'external', 'D:\\work\\projectA\\a.md', now) === false,
)

check(
  '没有目标路径时目录授权不生效（宁可再问一次）',
  grants.grantMatches(folderGrant, 'files', undefined, now) === false,
)

check(
  '过期后授权失效',
  grants.grantMatches(folderGrant, 'files', 'D:\\work\\projectA\\a.md', now + 60_001) === false,
)

const globalGrant = {
  id: 'g2',
  group: 'files',
  scope: 'global',
  expiresAt: null,
  createdAt: now,
}

check(
  '全局授权不看过期、不看路径',
  grants.grantMatches(globalGrant, 'files', 'C:\\anywhere\\x.txt', now + 10 ** 9),
)

check(
  '全局授权仍然受分组约束',
  grants.grantMatches(globalGrant, 'submit', 'C:\\anywhere\\x.txt', now) === false,
)

// ---- 3. 过期过滤与坏数据 --------------------------------------------------

check(
  'activeGrants 丢掉过期项',
  grants.activeGrants([folderGrant, globalGrant], now + 120_000).length === 1,
  `剩 ${grants.activeGrants([folderGrant, globalGrant], now + 120_000).length} 条`,
)

const badData = [
  null,
  42,
  { id: 'ok', group: 'files', scope: 'global', expiresAt: null, createdAt: now },
  { id: '', group: 'files', scope: 'global', expiresAt: null, createdAt: now },
  { id: 'x1', group: 'files', scope: 'weird', createdAt: now },
  { id: 'x2', group: 'files', scope: 'folder', createdAt: now },
  { id: 'x3', group: 'files', scope: 'global', expiresAt: 'soon', createdAt: now },
  { id: 'x4', group: 'files', scope: 'global', expiresAt: null, createdAt: 'later' },
]

const cleaned = grants.sanitizeGrants(badData)
check(
  'sanitizeGrants 只留下合法项，坏数据不拖垮整张表',
  cleaned.length === 1 && cleaned[0].id === 'ok',
  `留下 ${cleaned.length} 条：${cleaned.map((g) => g.id).join(',') || '无'}`,
)

check(
  'sanitizeGrants 对非数组输入返回空表',
  grants.sanitizeGrants('nope').length === 0,
)

// ---- 4. 描述文案 ----------------------------------------------------------

check(
  'describeGrant 说清楚位置与剩余时间',
  /projectA/.test(grants.describeGrant(folderGrant)) && /还剩|即将过期/.test(grants.describeGrant(folderGrant)),
  grants.describeGrant(folderGrant),
)

check(
  'describeGrant 对全局永久授权写「任何位置 · 一直允许」',
  grants.describeGrant(globalGrant) === '任何位置 · 一直允许',
  grants.describeGrant(globalGrant),
)

// ---- 5. UI：确认卡与设置页 ------------------------------------------------

const uiSource = fs.readFileSync(path.join(here, 'verify-grants.ui.mjs'), 'utf8').trim()
if (uiSource.length === 0) {
  console.log('\n（跳过 UI 段：verify-grants.ui.mjs 为空）')
} else {
  const ui = await import(pathToFileURL(path.join(here, 'verify-grants.ui.mjs')).href)
  const uiResults = await ui.run({ check, weaveRoot })
  check('UI 段执行完成', uiResults === true)
}

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} grant checks passed`)
process.exit(failed.length ? 1 : 0)
