// 批量重命名计划层的验收：纯 Node，不启动 Electron，不碰真实文件。
//
// 为什么值得单独一个脚本：改名的坑几乎全在"算"的那一步——Windows 的大小写
// 语义、保留名、以及 A→B、B→C 这种按顺序执行就会覆盖的顺序问题。这些规则如果
// 只在界面里手点才发现，等于没测。这里把 planRename 当纯函数逐条钉死。
//
//   node tools/verify-rename.mjs
//
// 退出码即结论：全过 0，有失败 1。

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { planRename, isSafeName, nameError, splitName } = require('../electron/rename-plan.cjs')

const results = []

function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const names = (result) => result.plan.map((item) => item.to)
const errors = (result) => result.plan.map((item) => item.error)
const find = (result, from) => result.plan.find((item) => item.from === from)

/* ---------------------------------------------------------------- 模板占位符 */

{
  const result = planRename(['照片.jpg', '视频.mp4'], { pattern: '{name}_{index:03}' })
  check(
    '模板 {name}_{index:03} 编号补零，扩展名自动补回',
    result.ok && names(result).join('|') === '照片_001.jpg|视频_002.mp4',
    names(result).join(' | '),
  )
}

{
  // 模板里自己写了 {ext}，就不该再补一遍。
  const result = planRename(['照片.jpg', '视频.mp4'], { pattern: '{name}_{index:03}{ext}' })
  check(
    '模板含 {ext} 时不重复补扩展名',
    result.ok && names(result).join('|') === '照片_001.jpg|视频_002.mp4',
    names(result).join(' | '),
  )
}

{
  const result = planRename(['照片.jpg'], { pattern: '{name}.{ext}' })
  check(
    '模板 {name}.{ext} 不产生双点',
    result.ok && names(result)[0] === '照片.jpg',
    names(result)[0],
  )
}

{
  const result = planRename(['照片.jpg'], { pattern: '{name}_{index:03}', keepExtension: false })
  check(
    'keepExtension:false 时模板结果不带扩展名',
    result.ok && names(result)[0] === '照片_001',
    names(result)[0],
  )
}

{
  const result = planRename(['照片.jpg', '照片.jpg'], { pattern: '{name}' })
  check('模板不变时 changed 为 false（不产生空操作）', !result.plan[0].changed && result.order.length === 0)
}

{
  const now = new Date(2026, 11, 6, 15, 30, 0)
  const result = planRename(['C:/Users/demo/Weave/素材/logo.svg'], { pattern: '{parent}-{name}-{date}{ext}', now })
  check(
    '占位符 {parent} / {date} 从路径和注入的日期取',
    result.ok && names(result)[0] === '素材-logo-20261206.svg',
    names(result)[0],
  )
}

{
  const result = planRename(['a.txt'], { pattern: '{name}_{nope}{ext}' })
  check(
    '未知占位符原样保留并给 warning',
    result.warnings.some((item) => item.kind === 'unknown-placeholder') && names(result)[0].includes('{nope}'),
    names(result)[0],
  )
}

/* -------------------------------------------------------------- 查找替换/正则 */

{
  const result = planRename(['IMG_001.png', 'IMG_002.png'], { find: 'IMG', replace: 'PHOTO' })
  check(
    '字符串查找替换只动主干，不动扩展名',
    result.ok && names(result).join('|') === 'PHOTO_001.png|PHOTO_002.png',
    names(result).join(' | '),
  )
}

{
  const result = planRename(['scan-01.tif', 'scan-02.tif'], {
    find: 'scan-(\\d+)',
    replace: 'p$1',
    isRegex: true,
  })
  check(
    '正则查找替换支持 $1 捕获组',
    result.ok && names(result).join('|') === 'p01.tif|p02.tif',
    names(result).join(' | '),
  )
}

{
  const result = planRename(['a.txt'], { find: '(', isRegex: true })
  check('非法正则变成逐项 error，而不是抛出去', Boolean(result.plan[0].error) && !result.ok, result.plan[0].error ?? '')
}

/* ------------------------------------------------------------------ 大小写 */

{
  const lower = planRename(['My Report.MD'], { caseMode: 'lower' })
  const upper = planRename(['My Report.MD'], { caseMode: 'upper' })
  const title = planRename(['my report.MD'], { caseMode: 'title' })
  check(
    '大小写模式 keep/lower/upper/title，扩展名不受影响',
    names(lower)[0] === 'my report.MD' && names(upper)[0] === 'MY REPORT.MD' && names(title)[0] === 'My Report.MD',
    `${names(lower)[0]} / ${names(upper)[0]} / ${names(title)[0]}`,
  )
}

/* -------------------------------------------------------------------- 冲突 */

{
  const result = planRename(['a.md', 'b.md'], { pattern: 'same{ext}' })
  check(
    '两个源映射到同一目标 → conflicts 非空、ok=false',
    result.conflicts.length > 0 && result.ok === false && result.conflicts[0].kind === 'duplicate',
    result.conflicts[0]?.message ?? '无冲突',
  )
}

{
  const result = planRename(['a.txt'], { pattern: '已存在{ext}', existing: ['a.txt', '已存在.txt'] })
  check(
    '目标已存在（不在本批次里）→ conflicts',
    result.conflicts.length === 1 && result.conflicts[0].kind === 'exists' && !result.ok,
    result.conflicts[0]?.message ?? '无冲突',
  )
}

{
  // Windows 语义：B.TXT 与 b.txt 是同一个名字，所以"目标已存在"必须能撞上。
  const result = planRename(['a.txt'], { targets: ['b.txt'], existing: ['a.txt', 'B.TXT'] })
  check(
    '目标已存在按大小写不敏感比较',
    result.conflicts.some((item) => item.kind === 'exists') && !result.ok,
    result.conflicts[0]?.message ?? '无冲突',
  )
}

{
  // 两个文件要改成只差大小写的名字：目录里放不下两个，也算冲突。
  const result = planRename(['1.txt', '2.txt'], { targets: ['A.txt', 'a.txt'] })
  check(
    'a.txt 与 A.txt 视为同一个名字（大小写不敏感冲突）',
    result.conflicts.some((item) => item.kind === 'duplicate') && !result.ok,
    result.conflicts[0]?.message ?? '无冲突',
  )
}

{
  const result = planRename(['a.txt'], { targets: ['A.txt'], existing: ['a.txt'] })
  check(
    '只改大小写的改名允许执行，不算冲突',
    result.ok && result.order.length === 1 && result.order[0].to === 'A.txt',
    JSON.stringify(result.order),
  )
}

{
  const result = planRename(['a.txt', 'b.txt'], { targets: ['b.txt', 'c.txt'], existing: ['a.txt', 'b.txt'] })
  check(
    '批次内的源不算"已存在"，交给执行顺序解决',
    result.conflicts.length === 0 && result.ok,
    JSON.stringify(result.conflicts),
  )
}

/* ---------------------------------------------------------- 非法字符与保留名 */

{
  const result = planRename(['a.txt', 'b.txt'], { targets: ['bad:name.txt', 'x/y.txt'] })
  check(
    '非法字符（: 与 /）逐项 error',
    result.plan.every((item) => Boolean(item.error)) && !result.ok,
    errors(result).join(' | '),
  )
}

{
  const result = planRename(['a.txt', 'b.txt', 'c.txt'], { targets: ['CON.txt', 'COM1.txt', 'nul'] })
  check(
    '保留名 CON/COM1/NUL 逐项 error（含带扩展名的写法）',
    result.plan.every((item) => Boolean(item.error)) && !result.ok,
    errors(result).join(' | '),
  )
}

{
  const result = planRename(['a.txt'], { targets: ['trailing.'] })
  check('以点结尾的名字被清理而不是报错', result.plan[0].to === 'trailing' && !result.plan[0].error, result.plan[0].to)
}

/* ---------------------------------------------------------------- 执行顺序 */

{
  // A→B、B→C：先执行 A→B 会把 B 覆盖掉，正确顺序必须是先 B→C 再 A→B。
  const result = planRename(['A.md', 'B.md'], {
    targets: ['B.md', 'C.md'],
    existing: ['A.md', 'B.md'],
  })
  const order = result.order.map((item) => `${item.from}→${item.to}`)
  check(
    'A→B、B→C 的拓扑顺序：先 B→C 再 A→B',
    result.ok && order.join(',') === 'B.md→C.md,A.md→B.md',
    order.join(' , '),
  )
}

{
  // 更长的链：A→B、B→C、C→D，必须整条倒过来跑。
  const result = planRename(['A.md', 'B.md', 'C.md'], {
    targets: ['B.md', 'C.md', 'D.md'],
    existing: ['A.md', 'B.md', 'C.md'],
  })
  const order = result.order.map((item) => item.to)
  check(
    '三级改名链倒序执行',
    result.ok && order.join(',') === 'D.md,C.md,B.md',
    result.order.map((item) => `${item.from}→${item.to}`).join(' , '),
  )
}

{
  // A→B、B→A：两条都得等对方腾地方，只靠改名做不到 → 成环报 warning。
  const result = planRename(['A.md', 'B.md'], {
    targets: ['B.md', 'A.md'],
    existing: ['A.md', 'B.md'],
  })
  check(
    '成环（A↔B）→ warnings 非空且不可执行',
    result.warnings.some((item) => item.kind === 'cycle') && result.ok === false,
    result.warnings.find((item) => item.kind === 'cycle')?.message ?? '无 warning',
  )
}

{
  const result = planRename(['a.txt', 'b.txt'], { targets: ['b.txt', 'c.txt'], existing: ['a.txt', 'b.txt', 'c.txt'] })
  check('顺序项里带得动 path，执行侧不用再猜', typeof result.order[0]?.path === 'string', result.order[0]?.path)
}

/* ------------------------------------------------------------ 名字合法性校验 */

{
  const good = ['正常.txt', 'a.b.c', '.gitignore', 'A B.md']
  const bad = ['a:b', 'a<b', 'CON', 'con.txt', 'LPT9.log', 'trailing ', 'x|y']
  check(
    'isSafeName 覆盖正常名与非法名',
    good.every((name) => isSafeName(name)) && bad.every((name) => !isSafeName(name)),
    bad.map((name) => `${name}=${nameError(name)}`).join(' ; '),
  )
}

{
  const { stem, ext } = splitName('report.tar.gz')
  check('splitName 只把最后一段当扩展名', stem === 'report.tar' && ext === '.gz', `${stem}|${ext}`)
}

/* ---------------------------------------------------------------------- 汇总 */

const passed = results.filter((item) => item.ok).length
const total = results.length
console.log(`\n${passed}/${total} 通过`)
if (passed !== total) {
  console.error('批量重命名计划层有未通过的断言')
  process.exit(1)
}
