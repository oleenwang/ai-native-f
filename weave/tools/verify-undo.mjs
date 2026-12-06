// 撤销与活动面板的验收。
//
// 撤销历史现在是**全局**的（`<userData>/undo/undo.log`，由主进程 configure 指定），
// 不再按文件夹各存一份。所以这个脚本除了"记录是否够还原""失败是否诚实"之外，
// 重点测**跨目录**：在 A 目录做的操作，切到 B 目录也要能看到、并且能撤回去。
//
// 分两段：
//   1) 纯 Node：直接测 electron/undo-log.cjs。每个分组换一个临时 store（configure
//      到本次 tmp 目录），互不污染；断言的是磁盘上文件真的变了，不是日志说变了。
//   2) UI：启动 Electron，先看"空历史"的诚实空态，运行中种一条真实记录，点刷新
//      让它出现，再点撤销，文件真的回到旧名。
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
import { pickPort, userDataPath } from './suite-env.mjs'

const require = createRequire(import.meta.url)
const { configure, record, list, undo, MAX_ENTRIES } = require('../electron/undo-log.cjs')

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

/** 每个分组一个独立的临时 store，避免上一组的历史影响 list 顺序断言。 */
function useStore(name) {
  const store = resetDir(path.join(root, name))
  configure(store)
  return { dir: store, log: path.join(store, 'undo.log') }
}

fs.mkdirSync(outDir, { recursive: true })
resetDir(root)

/* --------------------------------------------------------------------------
 * 1. 记录形状与真实撤销
 * ------------------------------------------------------------------------ */

const main = useStore('store-main')
const core = resetDir(path.join(root, 'core'))
const dest = path.join(core, 'dest')
fs.mkdirSync(dest)

// 真实的移动：core/a.txt → core/dest/a.txt
const movedFrom = path.join(core, 'a.txt')
const movedTo = path.join(dest, 'a.txt')
fs.writeFileSync(movedFrom, 'undo me\n', 'utf8')
fs.renameSync(movedFrom, movedTo)
const moveRec = record(core, { kind: 'move', reversible: true, before: { from: movedFrom }, after: { to: movedTo } })
check('move 记录写入成功', moveRec.ok && moveRec.entry?.kind === 'move', moveRec.error)
check(
  'move 记录带 id / at / reversible / undone / folder 字段',
  typeof moveRec.entry?.id === 'string' &&
    moveRec.entry.id.length > 0 &&
    Number.isFinite(Date.parse(moveRec.entry.at)) &&
    moveRec.entry.reversible === true &&
    moveRec.entry.undone === false &&
    typeof moveRec.entry.folder === 'string',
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
  '撤销历史写在 configure 指定的全局 store（不再是 <folder>/.folder/undo.log）',
  fs.existsSync(main.log) && !fs.existsSync(path.join(core, '.folder', 'undo.log')),
  main.log,
)

const listed = list(core)
check(
  'list 返回最近的操作，新的在前（folder 参数不参与定位）',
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

useStore('store-fail')
const failDir = resetDir(path.join(root, 'fail'))
const missingRec = record(failDir, {
  kind: 'move',
  reversible: true,
  before: { from: path.join(failDir, 'source.txt') },
  after: { to: path.join(failDir, 'missing.txt') },
})
const missingUndo = undo(failDir, missingRec.entry.id)
check('目标文件不在时撤销失败并说明原因', missingUndo.ok === false && /不在/.test(missingUndo.message), missingUndo.message)
// 全局历史：最新的就是刚记录的这条（folder 参数只用于显示）。
check('撤销失败不会被标成已撤销（还能重试）', list()[0]?.undone === false)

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
 * 4. 跨目录：撤销历史不跟着文件夹走（本次改动的目的）
 * ------------------------------------------------------------------------ */

const crossStore = useStore('store-cross')
const dirA = resetDir(path.join(root, 'cross', 'A'))
const dirB = resetDir(path.join(root, 'cross', 'B'))

const crossOld = path.join(dirA, '跨目录.txt')
const crossNew = path.join(dirA, '跨目录-改名.txt')
fs.writeFileSync(crossOld, 'cross folder\n', 'utf8')
fs.renameSync(crossOld, crossNew)
const crossRec = record(dirA, {
  kind: 'rename',
  reversible: true,
  before: { path: crossOld, name: '跨目录.txt' },
  after: { path: crossNew, name: '跨目录-改名.txt' },
})
check(
  '跨目录：记录里带 folder 字段并指向 A',
  crossRec.ok && path.resolve(String(crossRec.entry?.folder ?? '')) === path.resolve(dirA),
  String(crossRec.entry?.folder ?? crossRec.error),
)
check(
  '跨目录：日志只有一份，不在 A 目录下再建 .folder/undo.log',
  fs.existsSync(crossStore.log) && !fs.existsSync(path.join(dirA, '.folder', 'undo.log')),
)

// 切到 B 的上下文（folder 传 B）：A 那条仍然看得到。
const fromB = list(dirB, 50)
check(
  '跨目录：在 B 的上下文 list 仍能看到 A 的记录',
  fromB.some((entry) => entry.id === crossRec.entry?.id),
  fromB.map((entry) => entry.kind).join(' , '),
)

// 从 B 的上下文撤销 A 的记录：文件真的改回 A 里的旧名。
const crossUndo = undo(dirB, crossRec.entry.id)
check('跨目录：从 B 的上下文撤销 A 的操作成功', crossUndo.ok && crossUndo.kind === 'rename', crossUndo.message)
check(
  '跨目录：A 里的文件真的改回旧名',
  fs.existsSync(crossOld) && !fs.existsSync(crossNew),
  `${fs.existsSync(crossOld) ? '旧名在' : '旧名缺失'} / ${fs.existsSync(crossNew) ? '新名还在' : '新名已消失'}`,
)
check(
  '跨目录：撤销后全局列表里那条标成 undone',
  list(dirA, 50).find((entry) => entry.id === crossRec.entry?.id)?.undone === true,
)

// 再从 B 记录一条移动，确认"在哪记录"只影响展示，不分裂日志。
const crossMoveFrom = path.join(dirB, 'b.txt')
const crossMoveTo = path.join(dirB, 'moved', 'b.txt')
fs.mkdirSync(path.dirname(crossMoveTo), { recursive: true })
fs.writeFileSync(crossMoveFrom, 'b file\n', 'utf8')
fs.renameSync(crossMoveFrom, crossMoveTo)
const crossMoveRec = record(dirB, {
  kind: 'move',
  reversible: true,
  before: { from: crossMoveFrom },
  after: { to: crossMoveTo },
})
check(
  '跨目录：A、B 的记录在同一条历史里（全局 list 同时包含）',
  crossMoveRec.ok &&
    list(dirA, 50).some((entry) => entry.id === crossMoveRec.entry?.id) &&
    list(dirA, 50).some((entry) => entry.id === crossRec.entry?.id),
)

/* --------------------------------------------------------------------------
 * 5. 上限、坏行、非法输入
 * ------------------------------------------------------------------------ */

const capStore = useStore('store-cap')
for (let index = 0; index < MAX_ENTRIES + 5; index += 1) {
  record(capStore.dir, {
    kind: 'newFolder',
    reversible: true,
    before: { parent: capStore.dir },
    after: { path: path.join(capStore.dir, `d${index}`), name: `d${index}` },
  })
}
const capList = list(capStore.dir, 1000)
check(
  `上限 ${MAX_ENTRIES} 条是全局的，超出丢弃最旧`,
  capList.length === MAX_ENTRIES &&
    capList[0]?.after?.name === `d${MAX_ENTRIES + 4}` &&
    !capList.some((entry) => entry.after?.name === 'd0'),
  `${capList.length} 条，最新 ${capList[0]?.after?.name}`,
)
const logLines = fs
  .readFileSync(capStore.log, 'utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
check('undo.log 物理上也只保留上限条数', logLines.length === MAX_ENTRIES, `${logLines.length} 行`)

const corruptStore = useStore('store-corrupt')
record(corruptStore.dir, {
  kind: 'newFolder',
  before: { parent: corruptStore.dir },
  after: { path: path.join(corruptStore.dir, 'ok'), name: 'ok' },
})
fs.appendFileSync(corruptStore.log, 'not-json\n', 'utf8')
check('坏行只丢那一行，不拖垮整份撤销历史', list(corruptStore.dir).length === 1)

check('未知操作类型被拒绝', record(corruptStore.dir, { kind: 'copy' }).ok === false)
check(
  '不在允许根目录内的文件夹被拒绝（record 的 folder 仍走 allowlist）',
  record('\\\\no-such-host\\undo-share', {
    kind: 'move',
    before: { from: '\\\\no-such-host\\undo-share\\a' },
    after: { to: 'b' },
  }).ok === false,
)
check('空文件夹路径被拒绝', record('', { kind: 'move' }).ok === false)

/* --------------------------------------------------------------------------
 * 6. UI：空态 → 运行中种记录 → 刷新 → 撤销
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
  const userData = userDataPath(root, '.userdata')
  resetDir(userData)
  const uiRoot = resetDir(path.join(root, 'ui-folder'))
  const uiOther = resetDir(path.join(root, 'ui-other'))

  const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
  if (!fs.existsSync(electronExe)) {
    check('UI 段：Electron 可执行文件存在', false, electronExe)
    return
  }
  const port = pickPort(9487)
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

    await page.evaluate((target) => void window.__weaveRunAction?.('nav.go', { location: target }), uiRoot)
    await page.waitForTimeout(1000)

    const activityButton = page.locator('button.shell-statusbar__status', { hasText: '活动' })
    check('UI 段：状态栏有「活动」入口', (await activityButton.count()) > 0)
    await activityButton.first().click()
    await page.waitForTimeout(1000)
    check('UI 段：点「活动」打开面板', (await page.locator('[data-testid="activity-panel"]').count()) > 0)

    // 应用刚启动、undo.log 还没有任何记录：必须先看到诚实的空态。
    let emptyShown = false
    for (let waited = 0; waited < 5000; waited += 250) {
      if ((await page.locator('[data-testid="activity-undo-empty"]').count()) > 0) {
        emptyShown = true
        break
      }
      await page.waitForTimeout(250)
    }
    check('UI 段：全局历史为空时如实显示「还没有可撤销的操作」', emptyShown)
    check('UI 段：空态下不渲染任何假记录', (await page.locator('[data-testid="activity-undo-row"]').count()) === 0)

    // 运行中种一条真实记录：rename 真做了，记录写进 app 自己的 <userData>/undo。
    configure(path.join(userData, 'undo'))
    const uiOld = path.join(uiRoot, 'undo-me.txt')
    const uiNew = path.join(uiRoot, 'undo-me-renamed.txt')
    fs.writeFileSync(uiOld, 'ui undo\n', 'utf8')
    fs.renameSync(uiOld, uiNew)
    const seed = record(uiRoot, {
      kind: 'rename',
      reversible: true,
      before: { path: uiOld, name: 'undo-me.txt' },
      after: { path: uiNew, name: 'undo-me-renamed.txt' },
    })
    check('UI 段：运行中写入一条真实的 rename 记录', seed.ok, seed.error)

    await page.locator('[data-testid="activity-refresh"]').click()
    let rows = page.locator('[data-testid="activity-undo-row"]')
    let rowCount = 0
    for (let waited = 0; waited < 6000; waited += 250) {
      rowCount = await rows.count()
      if (rowCount > 0) break
      await page.waitForTimeout(250)
    }
    check('UI 段：点刷新后全局记录出现在面板里', rowCount === 1, `${rowCount} 条`)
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
      fs.existsSync(uiOld) && !fs.existsSync(uiNew),
      `${fs.existsSync(uiOld) ? '旧名在' : '旧名缺失'} / ${fs.existsSync(uiNew) ? '新名还在' : '新名已消失'}`,
    )
    check(
      'UI 段：已撤销的条目不再给撤销按钮',
      (await rows.first().locator('[data-testid="activity-undo-btn"]').count()) === 0,
    )

    // 切到另一个目录：全局历史不跟着文件夹走，记录还在。
    await page.evaluate((target) => void window.__weaveRunAction?.('nav.go', { location: target }), uiOther)
    await page.waitForTimeout(800)
    await page.locator('[data-testid="activity-refresh"]').click()
    await page.waitForTimeout(600)
    check(
      'UI 段：切到别的目录后，全局撤销记录仍在（不再按目录清空）',
      (await rows.count()) === 1 && (await rows.first().getAttribute('data-undone')) === 'true',
    )
    await page.screenshot({ path: path.join(outDir, '41-activity-global.png') })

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
