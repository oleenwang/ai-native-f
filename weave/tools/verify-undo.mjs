// 撤销与活动面板的验收。
//
// 分两段：
//   1) 纯 Node：直接测 electron/undo-log.cjs。撤销的价值全在"还原所需的信息是否
//      完整"（move 的两端绝对路径、rename 的旧名新名、newFolder 建在哪）和"失败
//      时是否诚实"（删除不可逆、同一条只撤一次、失败不标已撤销）。
//   2) UI：启动 Electron，真的打开活动面板，看到记录、点撤销、文件回到原名。
//
// 这里**不伪造**记录：文件移动/改名/建目录都用真实的 fs 操作，再把结果写进
// undo.log。撤销断言看的是磁盘上的文件真的变了，而不是日志里说变了。
//
//   node tools/verify-undo.mjs
//
// 退出码即结论：全过 0，有失败 1。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { record, list, undo, MAX_ENTRIES } = require('../electron/undo-log.cjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const outDir = path.join(weaveRoot, 'shots')
const root = path.join(outDir, `.undo-verify-${process.pid}`)

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/* --------------------------------------------------------------------------
 * 1. 记录形状与真实撤销
 * ------------------------------------------------------------------------ */

const core = resetDir(path.join(root, 'core'))
const dest = path.join(core, 'dest')
fs.mkdirSync(dest)

// 真实的移动：core/a.txt → core/dest/a.txt
const movedFrom = path.join(core, 'a.txt')
const movedTo = path.join(dest, 'a.txt')
fs.writeFileSync(movedFrom, 'undo me\n', 'utf8')
fs.renameSync(movedFrom, movedTo)
const moveRec = record(core, { kind: 'move', reversible: true, before: { from: movedFrom }, after: { to: movedTo } })
check('move 记录写入成功', moveRec.ok && moveRec.entry?.kind === 'move')
check(
  'move 记录带 id / at / reversible / undone 字段',
  typeof moveRec.entry?.id === 'string' &&
    moveRec.entry.id.length > 0 &&
    Number.isFinite(Date.parse(moveRec.entry.at)) &&
    moveRec.entry.reversible === true &&
    moveRec.entry.undone === false,
  `${moveRec.entry?.id} @ ${moveRec.entry?.at}`,
)
check(
  'move 记录 from/to 都是绝对路径（还原不靠猜）',
  path.isAbsolute(String(moveRec.entry?.before?.from)) && path.isAbsolute(String(moveRec.entry?.after?.to)),
  `${moveRec.entry?.before?.from} → ${moveRec.entry?.after?.to}`,
)

// 真实的重命名：dest/a.txt → dest/b.txt
const renamedFrom = movedTo
const renamedTo = path.join(dest, 'b.txt')
fs.renameSync(renamedFrom, renamedTo)
const renameRec = record(core, {
  kind: 'rename',
  reversible: true,
  before: { path: renamedFrom, name: 'a.txt' },
  after: { path: renamedTo, name: 'b.txt' },
})
check(
  'rename 记录同时保留旧名与新名',
  renameRec.ok && renameRec.entry?.before?.name === 'a.txt' && renameRec.entry?.after?.name === 'b.txt',
  `${renameRec.entry?.before?.name} → ${renameRec.entry?.after?.name}`,
)

// 真实的新建目录
const createdDir = path.join(core, 'newdir')
fs.mkdirSync(createdDir)
const folderRec = record(core, {
  kind: 'newFolder',
  reversible: true,
  before: { parent: core },
  after: { path: createdDir, name: 'newdir' },
})
check(
  'newFolder 记录建在哪个目录',
  folderRec.ok && folderRec.entry?.before?.parent === core && folderRec.entry?.after?.path === createdDir,
  folderRec.entry?.after?.path,
)

check(
  '撤销记录落在 <folder>/.folder/undo.log（独立文件，不是 events.log）',
  fs.existsSync(path.join(core, '.folder', 'undo.log')) && !fs.existsSync(path.join(core, '.folder', 'events.log')),
)

const listed = list(core)
check(
  'list 返回最近的操作，新的在前',
  listed.length === 3 && listed[0].kind === 'newFolder' && listed[1].kind === 'rename' && listed[2].kind === 'move',
  listed.map((entry) => entry.kind).join(' , '),
)

// 撤销 rename：b.txt 改回 a.txt
const undoRename = undo(core, renameRec.entry.id)
check('undo rename 成功', undoRename.ok && undoRename.kind === 'rename', undoRename.message)
check('undo rename 后磁盘上旧名回来了', fs.existsSync(renamedFrom) && !fs.existsSync(renamedTo))

// 撤销 move：dest/a.txt 回到 core/a.txt
const undoMove = undo(core, moveRec.entry.id)
check('undo move 成功', undoMove.ok && undoMove.kind === 'move', undoMove.message)
check('undo move 后文件回到原位', fs.existsSync(movedFrom) && !fs.existsSync(movedTo))

// 撤销 newFolder：空目录消失
const undoFolder = undo(core, folderRec.entry.id)
check('undo newFolder 成功', undoFolder.ok && undoFolder.kind === 'newFolder', undoFolder.message)
check('undo newFolder 后目录消失', !fs.existsSync(createdDir))

// 同一条只能撤一次
const repeat = undo(core, renameRec.entry.id)
check('重复撤销同一条被拒绝', repeat.ok === false && /已经撤销/.test(repeat.message), repeat.message)
check('撤销后条目标成 undone', list(core).every((entry) => entry.undone === true))

/* --------------------------------------------------------------------------
 * 2. 删除：不可逆，且不能假装可逆
 * ------------------------------------------------------------------------ */

const deleteRec = record(core, {
  kind: 'delete',
  // 调用方就算写 true 也不能骗人：回收站由系统持有。
  reversible: true,
  before: { paths: [path.join(core, 'gone.txt')] },
  after: { trashed: true },
})
check('delete 即使调用方写 reversible:true 也强制标成不可逆', deleteRec.ok && deleteRec.entry?.reversible === false)
const deleteUndo = undo(core, deleteRec.entry.id)
check(
  'undo delete 返回失败并提示去回收站',
  deleteUndo.ok === false && deleteUndo.kind === 'delete' && /回收站/.test(deleteUndo.message),
  deleteUndo.message,
)

/* --------------------------------------------------------------------------
 * 3. 失败必须诚实：不标记 undone，还能重试
 * ------------------------------------------------------------------------ */

const failDir = resetDir(path.join(root, 'fail'))
const missingRec = record(failDir, {
  kind: 'move',
  reversible: true,
  before: { from: path.join(failDir, 'source.txt') },
  after: { to: path.join(failDir, 'missing.txt') },
})
const missingUndo = undo(failDir, missingRec.entry.id)
check('目标文件不在时撤销失败并说明原因', missingUndo.ok === false && /不在/.test(missingUndo.message), missingUndo.message)
check('撤销失败不会被标成已撤销（还能重试）', list(failDir)[0]?.undone === false)

// 新建的目录里后来放了东西：不能连带删掉
const nonEmptyDir = path.join(failDir, 'nonempty')
fs.mkdirSync(nonEmptyDir)
fs.writeFileSync(path.join(nonEmptyDir, 'later.txt'), 'user data\n', 'utf8')
const nonEmptyRec = record(failDir, {
  kind: 'newFolder',
  reversible: true,
  before: { parent: failDir },
  after: { path: nonEmptyDir, name: 'nonempty' },
})
const nonEmptyUndo = undo(failDir, nonEmptyRec.entry.id)
check(
  '新建目录已有内容时拒绝删除（不连带删用户后来放的东西）',
  nonEmptyUndo.ok === false && /已经有/.test(nonEmptyUndo.message) && fs.existsSync(path.join(nonEmptyDir, 'later.txt')),
  nonEmptyUndo.message,
)

// 原位置被占用：不覆盖
const occupiedFrom = path.join(failDir, 'occupied.txt')
const occupiedTo = path.join(failDir, 'occupied-moved.txt')
fs.writeFileSync(occupiedTo, 'moved\n', 'utf8')
fs.writeFileSync(occupiedFrom, 'existing\n', 'utf8')
const occupiedRec = record(failDir, {
  kind: 'move',
  reversible: true,
  before: { from: occupiedFrom },
  after: { to: occupiedTo },
})
const occupiedUndo = undo(failDir, occupiedRec.entry.id)
check(
  '原位置已有同名文件时不覆盖，撤销失败',
  occupiedUndo.ok === false && /占用/.test(occupiedUndo.message),
  occupiedUndo.message,
)

/* --------------------------------------------------------------------------
 * 4. 上限、坏行、非法输入
 * ------------------------------------------------------------------------ */

const capDir = resetDir(path.join(root, 'cap'))
for (let index = 0; index < MAX_ENTRIES + 5; index += 1) {
  record(capDir, {
    kind: 'newFolder',
    reversible: true,
    before: { parent: capDir },
    after: { path: path.join(capDir, `d${index}`), name: `d${index}` },
  })
}
const capList = list(capDir, 1000)
check(
  `上限 ${MAX_ENTRIES} 条，超出丢弃最旧`,
  capList.length === MAX_ENTRIES &&
    capList[0]?.after?.name === `d${MAX_ENTRIES + 4}` &&
    !capList.some((entry) => entry.after?.name === 'd0'),
  `${capList.length} 条，最新 ${capList[0]?.after?.name}`,
)
const logLines = fs
  .readFileSync(path.join(capDir, '.folder', 'undo.log'), 'utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
check('undo.log 物理上也只保留上限条数', logLines.length === MAX_ENTRIES, `${logLines.length} 行`)

const corruptDir = resetDir(path.join(root, 'corrupt'))
record(corruptDir, { kind: 'newFolder', before: { parent: corruptDir }, after: { path: path.join(corruptDir, 'ok'), name: 'ok' } })
fs.appendFileSync(path.join(corruptDir, '.folder', 'undo.log'), 'not-json\n', 'utf8')
check('坏行只丢那一行，不拖垮整份撤销历史', list(corruptDir).length === 1)

check('未知操作类型被拒绝', record(core, { kind: 'copy' }).ok === false)
check(
  '不在允许根目录内的文件夹被拒绝（路径仍走 allowlist）',
  record('\\\\no-such-host\\undo-share', { kind: 'move', before: { from: '\\\\no-such-host\\undo-share\\a' }, after: { to: 'b' } }).ok === false,
)
check('空文件夹路径被拒绝', record('', { kind: 'move' }).ok === false)

/* --------------------------------------------------------------------------
 * 5. UI：真的打开活动面板，点撤销
 * ------------------------------------------------------------------------ */

function probeCdp(port) {
  return new Promise((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${port}/json/version`, { timeout: 1200 }, (res) => {
      res.resume()
      resolve(true)
    })
    request.on('error', reject)
    request.on('timeout', () => {
      request.destroy()
      reject(new Error('timeout'))
    })
  })
}

async function runUi() {
  const userData = path.join(root, '.userdata')
  resetDir(userData)
  const uiRoot = resetDir(path.join(root, 'ui-folder'))
  const uiEmpty = resetDir(path.join(root, 'ui-empty'))
  const oldName = path.join(uiRoot, 'undo-me.txt')
  const newName = path.join(uiRoot, 'undo-me-renamed.txt')
  fs.writeFileSync(oldName, 'ui undo\n', 'utf8')
  fs.renameSync(oldName, newName)
  const seed = record(uiRoot, {
    kind: 'rename',
    reversible: true,
    before: { path: oldName, name: 'undo-me.txt' },
    after: { path: newName, name: 'undo-me-renamed.txt' },
  })
  check('UI 段：预置一条真实的 rename 记录', seed.ok)

  const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
  if (!fs.existsSync(electronExe)) {
    check('UI 段：Electron 可执行文件存在', false, electronExe)
    return
  }
  const port = 9487
  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawn(electronExe, [path.join(weaveRoot, 'electron', 'main.cjs'), `--remote-debugging-port=${port}`], {
    cwd: weaveRoot,
    env,
    stdio: 'ignore',
  })

  let browser = null
  try {
    let ready = false
    for (let attempt = 0; attempt < 60 && !ready; attempt += 1) {
      try {
        await probeCdp(port)
        ready = true
      } catch {
        await sleep(400)
      }
    }
    check('UI 段：Electron 调试端口可用', ready)
    if (!ready) return

    const { chromium } = await import('playwright-core')
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    let page = null
    for (let attempt = 0; attempt < 40 && !page; attempt += 1) {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (candidate.url().includes('index.html')) page = candidate
        }
      }
      if (!page) await sleep(300)
    }
    check('UI 段：找到应用页面', Boolean(page))
    if (!page) return
    await page.waitForTimeout(2500)

    // 切到放有撤销记录的目录。
    await page.evaluate((target) => void window.__weaveRunAction?.('nav.go', { location: target }), uiRoot)
    await page.waitForTimeout(1200)

    const activityButton = page.locator('button.shell-statusbar__status', { hasText: '活动' })
    check('UI 段：状态栏有「活动」入口', (await activityButton.count()) > 0)
    await activityButton.first().click()
    await page.waitForTimeout(1000)

    check('UI 段：点「活动」打开面板', (await page.locator('[data-testid="activity-panel"]').count()) > 0)

    const rows = page.locator('[data-testid="activity-undo-row"]')
    const rowCount = await rows.count()
    check('UI 段：面板列出可撤销记录', rowCount >= 1, `${rowCount} 条`)
    const firstRowText = rowCount ? await rows.first().innerText() : ''
    check(
      'UI 段：记录写清动作与路径',
      /重命名/.test(firstRowText) && /undo-me/.test(firstRowText),
      firstRowText.replace(/\s+/g, ' ').slice(0, 80),
    )

    check('UI 段：有 AI 审计段落', (await page.locator('[data-testid="activity-audit-section"]').count()) > 0)
    const auditRows = await page.locator('[data-testid="activity-audit-row"]').count()
    const auditEmpty = await page.locator('[data-testid="activity-audit-empty"]').count()
    check(
      'UI 段：审计段要么有记录、要么明确说没有（不显示假数据）',
      auditRows > 0 || auditEmpty === 1,
      `${auditRows} 条记录 / 空态 ${auditEmpty}`,
    )

    fs.mkdirSync(outDir, { recursive: true })
    await page.screenshot({ path: path.join(outDir, '40-activity-undo.png') })

    // 点撤销：文件真的回到旧名。
    await page.locator('[data-testid="activity-undo-btn"]').first().click()
    let undoneFlag = 'false'
    for (let waited = 0; waited < 6000; waited += 200) {
      undoneFlag = (await rows.first().getAttribute('data-undone').catch(() => 'false')) ?? 'false'
      if (undoneFlag === 'true') break
      await page.waitForTimeout(200)
    }
    check('UI 段：点撤销后该条标成已撤销', undoneFlag === 'true', undoneFlag)
    check(
      'UI 段：点撤销后磁盘上的文件真的改回旧名',
      fs.existsSync(oldName) && !fs.existsSync(newName),
      `${fs.existsSync(oldName) ? '旧名在' : '旧名缺失'} / ${fs.existsSync(newName) ? '新名还在' : '新名已消失'}`,
    )
    check(
      'UI 段：已撤销的条目不再给撤销按钮',
      (await rows.first().locator('[data-testid="activity-undo-btn"]').count()) === 0,
    )

    // 空文件夹：如实说没有，而不是显示上一条目录的记录。
    await page.evaluate((target) => void window.__weaveRunAction?.('nav.go', { location: target }), uiEmpty)
    let emptyShown = false
    for (let waited = 0; waited < 5000; waited += 250) {
      if ((await page.locator('[data-testid="activity-undo-empty"]').count()) > 0) {
        emptyShown = true
        break
      }
      await page.waitForTimeout(250)
    }
    check('UI 段：空文件夹如实显示「还没有可撤销的操作」', emptyShown)
    await page.screenshot({ path: path.join(outDir, '41-activity-empty.png') })

    await page.locator('[data-testid="activity-close"]').click()
    await page.waitForTimeout(400)
    check('UI 段：关闭按钮收起面板', (await page.locator('[data-testid="activity-panel"]').count()) === 0)
  } finally {
    if (browser) await browser.close().catch(() => {})
    child.kill()
    await sleep(900)
  }
}

/* -------------------------------------------------------------------------- */

let uiError = null
try {
  await runUi()
} catch (error) {
  uiError = error
  check('UI 段执行完成（无异常）', false, String(error?.message ?? error))
}

// 清掉本次的临时目录，不给下一轮留脏状态。
try {
  fs.rmSync(root, { recursive: true, force: true })
} catch {
  /* 文件仍被占用时留给系统临时目录，不影响结论 */
}

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} undo checks passed`)
if (uiError) console.error(`UI 段异常：${uiError.message}`)
process.exit(failed.length ? 1 : 0)
