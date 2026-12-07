// P0-1 验收：操作结果预演（Validate / Preview / Execute）。
//
// 契约见 docs/ops-preview.md。这里覆盖它列的 8 条机器验收：
//
//   1. preview 对 move/rename/delete/newFolder 各给出正确的 changes
//   2. preview 不写盘：调用前后目录的 mtime、文件数、哈希全都不变
//   3. 目标已存在时 preview 给出 overwrite + warning
//   4. validate 拒绝时给出人话理由
//   5. 执行后实际情况与 preview 一致时 divergence 为空
//   6. 故意制造偏差时 divergence 非空且说明清楚
//   7. 空清单 + 有 warnings 时对话框不会显示"没有改动"
//   8. UI：确认卡真的渲染出改动清单和警告
//
// 为什么走真 Electron + CDP 而不是 require 模块：preview / validate / 确认卡 / 偏差
// 比对分处渲染进程与 IPC 两侧，只有驱动真实应用才能证明"用户看到的"和"执行的"是同一条路。
//
// 所有文件操作都在系统临时目录里自建自清，绝不碰用户的真实文件。
//
//   node tools/verify-ops-preview.mjs
//
// 退出码即结论：全过 0，有失败 1。

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { freePort, pickPort, userDataPath } from './suite-env.mjs'
import { removeDirWithRetry } from './test-utils.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const userData = userDataPath(here, '.ops-preview-userdata')
const outDir = path.join(weaveRoot, 'shots')

fs.mkdirSync(outDir, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 目录的完整快照：每条路径的 mtime / 大小 / 内容哈希。用来证明 preview 没写盘。 */
function snapshotTree(root) {
  const rows = []
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      rows.push({
        rel: path.relative(root, full).replace(/\\/g, '/'),
        dir: stat.isDirectory(),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        hash: stat.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') : null,
      })
      if (stat.isDirectory()) walk(full)
    }
  }
  walk(root)
  return rows
}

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

/** 建一份临时工作区：每个操作一个目录，互不干扰。 */
function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-ops-preview-'))
  const dirs = {
    root,
    from: path.join(root, 'from'),
    to: path.join(root, 'to'),
    exists: path.join(root, 'exists'),
    rename: path.join(root, 'rename'),
    remove: path.join(root, 'remove'),
    fresh: path.join(root, 'fresh'),
    ui: path.join(root, 'ui'),
    uiTo: path.join(root, 'uiTo'),
  }
  for (const dir of Object.values(dirs)) {
    if (dir !== root) fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(path.join(dirs.from, 'a.txt'), 'alpha\n', 'utf8')
  fs.writeFileSync(path.join(dirs.from, 'b.txt'), 'beta!\n', 'utf8')
  fs.writeFileSync(path.join(dirs.to, 'keep.txt'), 'keep\n', 'utf8')
  fs.writeFileSync(path.join(dirs.exists, 'a.txt'), 'already here\n', 'utf8')
  fs.writeFileSync(path.join(dirs.rename, 'r.txt'), 'rename me\n', 'utf8')
  fs.writeFileSync(path.join(dirs.rename, 'existing.txt'), 'occupied\n', 'utf8')
  fs.writeFileSync(path.join(dirs.remove, 'x.txt'), 'xxx\n', 'utf8')
  fs.writeFileSync(path.join(dirs.remove, 'y.txt'), 'yyyy\n', 'utf8')
  fs.writeFileSync(path.join(dirs.ui, 'u1.txt'), 'one\n', 'utf8')
  fs.writeFileSync(path.join(dirs.ui, 'u2.txt'), 'two\n', 'utf8')
  return dirs
}

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)

  const workspace = makeWorkspace()
  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  const port = pickPort(await freePort())
  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE

  const app = spawn(electronExe, [mainEntry, `--remote-debugging-port=${port}`], {
    cwd: weaveRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const appErrors = []
  app.stderr.setEncoding('utf8')
  app.stderr.on('data', (chunk) => {
    const text = String(chunk)
    if (/Error|error/.test(text) && !/cache/i.test(text)) appErrors.push(text.trim())
  })

  let browser = null
  try {
    // 1) 等 CDP 就绪，连上应用页面。
    let ready = false
    for (let attempt = 0; attempt < 90; attempt += 1) {
      try {
        await probeCdp(port)
        ready = true
        break
      } catch {
        await sleep(400)
      }
    }
    if (!ready) throw new Error('Electron 的 CDP 端口没起来')

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    let page = null
    for (let attempt = 0; attempt < 50 && !page; attempt += 1) {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (candidate.url().includes('index.html')) page = candidate
        }
      }
      if (!page) await sleep(300)
    }
    if (!page) throw new Error('没找到应用页面')

    // 等动作表与预演入口都挂到 window 上：这说明渲染层已经进入可用状态。
    let hooksReady = false
    for (let attempt = 0; attempt < 60; attempt += 1) {
      hooksReady = await page.evaluate(
        () => typeof window.__weaveRunAction === 'function' && typeof window.__weavePreview === 'function',
      )
      if (hooksReady) break
      await sleep(300)
    }
    if (!hooksReady) throw new Error('__weaveRunAction / __weavePreview 没有发布出来')

    const preview = (action, args) =>
      page.evaluate(([name, payload]) => window.__weavePreview?.(name, payload) ?? null, [action, args])
    const run = (action, args) =>
      page.evaluate(([name, payload]) => window.__weaveRunAction?.(name, payload) ?? null, [action, args])

    const hasConfirm = async () => (await page.locator('.confirm').count()) > 0
    const waitConfirm = async (timeout = 8000) => {
      for (let waited = 0; waited < timeout; waited += 150) {
        if (await hasConfirm()) return true
        await page.waitForTimeout(150)
      }
      return false
    }
    const confirmText = async () =>
      (await page.locator('.confirm').first().innerText().catch(() => '')).replace(/\s+/g, ' ')
    const cancel = async () => {
      await page.locator('.confirm .iconbtn', { hasText: '取消' }).first().click().catch(() => {})
      await page.waitForTimeout(400)
    }

    /* ------------------------------------------------------------------ *
     * 1. preview 对四个操作各给出正确的 changes
     * ------------------------------------------------------------------ */
    const movePreview = await preview('file.move', {
      paths: [path.join(workspace.from, 'a.txt'), path.join(workspace.from, 'b.txt')],
      dest: workspace.to,
    })
    const moveChanges = movePreview?.preview?.changes ?? []
    const moveOk =
      moveChanges.length === 2 &&
      moveChanges.every((change) => change.kind === 'move') &&
      moveChanges.some(
        (change) =>
          change.from === path.join(workspace.from, 'a.txt') &&
          change.to === path.join(workspace.to, 'a.txt'),
      ) &&
      moveChanges.some(
        (change) =>
          change.from === path.join(workspace.from, 'b.txt') &&
          change.to === path.join(workspace.to, 'b.txt'),
      )
    check(
      '1a preview.move 逐条列出 2 个文件从哪到哪',
      moveOk,
      JSON.stringify(movePreview?.preview ?? movePreview),
    )

    const renamePreview = await preview('file.rename', {
      path: path.join(workspace.rename, 'r.txt'),
      name: 'r-renamed.txt',
    })
    const renameChange = renamePreview?.preview?.changes?.[0]
    check(
      '1b preview.rename 给出 from → to',
      renameChange?.kind === 'rename' &&
        renameChange.from === path.join(workspace.rename, 'r.txt') &&
        renameChange.to === path.join(workspace.rename, 'r-renamed.txt'),
      JSON.stringify(renamePreview?.preview ?? renamePreview),
    )

    const deletePreview = await preview('file.delete', {
      paths: [path.join(workspace.remove, 'x.txt'), path.join(workspace.remove, 'y.txt')],
    })
    const deleteChanges = deletePreview?.preview?.changes ?? []
    check(
      '1c preview.delete 逐条列出要移到回收站的文件与大小',
      deleteChanges.length === 2 &&
        deleteChanges.every((change) => change.kind === 'delete') &&
        deleteChanges[0].size === 4 &&
        deleteChanges[1].size === 5,
      JSON.stringify(deletePreview?.preview ?? deletePreview),
    )

    const newFolderPreview = await preview('file.newFolder', {
      dir: workspace.fresh,
      name: '报告',
    })
    const newFolderChange = newFolderPreview?.preview?.changes?.[0]
    check(
      '1d preview.newFolder 给出要创建的路径',
      newFolderChange?.kind === 'create' && newFolderChange.path === path.join(workspace.fresh, '报告'),
      JSON.stringify(newFolderPreview?.preview ?? newFolderPreview),
    )

    /* ------------------------------------------------------------------ *
     * 2. preview 不写盘（这条最容易破：推断需要读目录，但绝不能顺手建 .folder）
     * ------------------------------------------------------------------ */
    const before = snapshotTree(workspace.root)
    await preview('file.move', {
      paths: [path.join(workspace.from, 'a.txt')],
      dest: workspace.to,
    })
    await preview('file.rename', { path: path.join(workspace.rename, 'r.txt'), name: 'r2.txt' })
    await preview('file.delete', { paths: [path.join(workspace.remove, 'x.txt')] })
    await preview('file.newFolder', { dir: workspace.fresh, name: '报告' })
    await preview('file.newFolder', { dir: workspace.fresh, name: '报告' })
    await preview('file.move', { paths: [path.join(workspace.from, 'a.txt')], dest: workspace.exists })
    const after = snapshotTree(workspace.root)
    check(
      '2 preview 不写盘：调用前后 mtime / 文件数 / 哈希完全一致',
      JSON.stringify(before) === JSON.stringify(after),
      `${before.length} 个条目`,
    )

    /* ------------------------------------------------------------------ *
     * 3. 目标已存在 → overwrite + warning
     * ------------------------------------------------------------------ */
    const overwriteMove = await preview('file.move', {
      paths: [path.join(workspace.from, 'a.txt')],
      dest: workspace.exists,
    })
    const overwriteChange = overwriteMove?.preview?.changes?.[0]
    check(
      '3a 移动目标已存在时 preview 给出 overwrite + warning',
      overwriteChange?.kind === 'overwrite' &&
        overwriteChange.path === path.join(workspace.exists, 'a.txt') &&
        (overwriteMove?.preview?.warnings ?? []).some((warning) => warning.includes('已存在')),
      JSON.stringify(overwriteMove?.preview ?? overwriteMove),
    )

    const overwriteRename = await preview('file.rename', {
      path: path.join(workspace.rename, 'r.txt'),
      name: 'existing.txt',
    })
    check(
      '3b 重命名目标已存在时 preview 给出 overwrite + warning',
      overwriteRename?.preview?.changes?.[0]?.kind === 'overwrite' &&
        (overwriteRename?.preview?.warnings ?? []).length > 0,
      JSON.stringify(overwriteRename?.preview ?? overwriteRename),
    )

    /* ------------------------------------------------------------------ *
     * 4. validate 拒绝时给出人话理由
     * ------------------------------------------------------------------ */
    const rejected = await preview('file.move', {
      paths: [path.join(workspace.from, 'a.txt')],
      dest: 'relative/dir',
    })
    const why = rejected?.validation?.why ?? ''
    check(
      '4 validate 拒绝时给出人话理由（中文、说清哪个参数不对）',
      rejected?.validation?.enabled === false && /[\u4e00-\u9fa5]/.test(why) && why.includes('绝对路径'),
      `enabled=${rejected?.validation?.enabled} why=${why}`,
    )

    /* ------------------------------------------------------------------ *
     * 5. 执行与预演一致 → divergence 为空
     * ------------------------------------------------------------------ */
    const consistent = await run('file.newFolder', { dir: workspace.fresh, name: '对齐' })
    check(
      '5 执行结果与预演一致时 divergence 为空',
      consistent?.ok === true &&
        (!consistent.divergence || consistent.divergence.length === 0) &&
        fs.existsSync(path.join(workspace.fresh, '对齐')),
      JSON.stringify(consistent),
    )

    /* ------------------------------------------------------------------ *
     * 6. 预演之后偷偷改文件 → 执行 → divergence 非空且说明清楚
     *
     * 关键在时序：确认卡打开时预演快照已经固定，此时再制造冲突，执行的就不再是
     * 用户看到的那件事 —— 必须被报告出来。
     * ------------------------------------------------------------------ */
    const renameFrom = path.join(workspace.rename, 'r.txt')
    const renameTo = path.join(workspace.rename, 'sabotage.txt')
    const pendingRename = run('file.rename', { path: renameFrom, name: 'sabotage.txt' })
    const cardShown = await waitConfirm()
    const cardBefore = cardShown ? await confirmText() : ''
    // 预演已经发生、用户还没点确认：此刻偷偷造出同名目标，执行必然对不上。
    fs.writeFileSync(renameTo, 'sabotage\n', 'utf8')
    if (cardShown) {
      await page.locator('.confirm .iconbtn--accent').first().click()
    }
    const diverged = await pendingRename
    const divergenceText = (diverged?.divergence ?? []).join(' | ')
    check(
      '6 预演后被改文件：执行结果和预演不一致，divergence 说清哪里不一样',
      cardShown &&
        cardBefore.includes('sabotage.txt') &&
        diverged?.ok === false &&
        (diverged?.divergence ?? []).length > 0 &&
        /执行失败/.test(divergenceText) &&
        /没有发生/.test(divergenceText),
      JSON.stringify(diverged),
    )
    await page.waitForTimeout(500)

    /* ------------------------------------------------------------------ *
     * 7. 空清单 + 有 warnings：对话框必须如实说明，不能显示"没有改动"
     * ------------------------------------------------------------------ */
    const ghost = path.join(workspace.root, 'gone', 'never-existed.txt')
    const ghostPreview = await preview('file.delete', { paths: [ghost] })
    check(
      '7a 预演可以返回空清单 + 警告（不假装没问题）',
      (ghostPreview?.preview?.changes ?? []).length === 0 &&
        (ghostPreview?.preview?.warnings ?? []).length > 0 &&
        !ghostPreview?.preview?.unavailable,
      JSON.stringify(ghostPreview?.preview ?? ghostPreview),
    )
    void run('file.delete', { paths: [ghost] })
    const ghostCardShown = await waitConfirm()
    const ghostCard = ghostCardShown ? await confirmText() : ''
    check(
      '7b 空清单 + 警告时确认卡如实说明，且不出现"没有改动"',
      ghostCardShown &&
        ghostCard.includes('⚠') &&
        ghostCard.includes('never-existed.txt') &&
        !ghostCard.includes('没有改动'),
      ghostCard.slice(0, 140),
    )
    if (ghostCardShown) await cancel()

    /* ------------------------------------------------------------------ *
     * 8. UI：确认卡真的渲染出改动清单和警告
     * ------------------------------------------------------------------ */
    void run('file.delete', {
      paths: [path.join(workspace.ui, 'u1.txt'), path.join(workspace.ui, 'u2.txt')],
    })
    const uiCardShown = await waitConfirm()
    const changeRows = await page.locator('.confirm .confirm__change').count()
    const warningRows = await page.locator('.confirm .confirm__warning').count()
    const uiCard = uiCardShown ? await confirmText() : ''
    check(
      '8 确认卡渲染出逐条改动清单 + ⚠ 警告段',
      uiCardShown &&
        changeRows === 2 &&
        warningRows >= 1 &&
        uiCard.includes('u1.txt') &&
        uiCard.includes('u2.txt') &&
        uiCard.includes('→') &&
        uiCard.includes('⚠'),
      `${changeRows} 条改动 / ${warningRows} 条警告`,
    )
    // 取消必须什么都不做：这是"预演—确认"模型最低的承诺。
    if (uiCardShown) await cancel()
    check(
      '8b 取消后文件一个都没动',
      fs.existsSync(path.join(workspace.ui, 'u1.txt')) && fs.existsSync(path.join(workspace.ui, 'u2.txt')),
    )
  } finally {
    if (browser) await browser.close().catch(() => {})
    app.kill()
    await sleep(1000)
    removeDirWithRetry(userData)
    removeDirWithRetry(workspace.root)
    if (appErrors.length) {
      console.error('\n应用 stderr（尾部）：')
      for (const line of appErrors.slice(-6)) console.error(`  ${line.slice(0, 300)}`)
    }
  }

  const passed = results.filter((item) => item.ok).length
  const failed = results.filter((item) => !item.ok)
  if (failed.length) {
    console.error('\nfailed checks:')
    for (const item of failed) console.error(`  - ${item.name}: ${item.detail}`)
  }
  console.log(`\n${passed}/${results.length} ops-preview checks passed`)
  fs.writeFileSync(
    path.join(outDir, 'ops-preview-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('P0-1 FAILED: ' + (error?.stack ?? error))
  process.exit(1)
})
