// 浏览交互验收：对着"做得最好的文件管理器"和"最典型的失败案例"逐条核对。
//
// 这些检查项的来源不是我的想象，是社区里真实的 bug 报告和公认的强项：
//   1. Windows 资源管理器长期被投诉：外部改了文件列表不刷新，要手按 F5
//   2. Nextcloud issue #53031：从子目录返回上级后滚动位置丢失，"找不回刚才的位置"
//   3. Total Commander 被公认强在键盘可盲操：定位 → 选择 → 操作，全程不碰鼠标
//   4. 目录被删后还显示旧内容，等于把"不存在"谎报成"空"
//
// 每一条都对应一个用户能感知的后果，不是"为了覆盖率"。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createChecker, launchWeave, WEAVE_ROOT } from './electron-fixture.mjs'

const { check, finish } = createChecker()

const sandbox = fs.mkdtempSync(path.join(WEAVE_ROOT, 'shots', '.browse-ux-'))
const folder = path.join(sandbox, 'files')
fs.mkdirSync(folder, { recursive: true })
for (let index = 1; index <= 80; index += 1) {
  fs.writeFileSync(path.join(folder, `file-${String(index).padStart(2, '0')}.txt`), `content ${index}\n`)
}
fs.mkdirSync(path.join(folder, 'sub'), { recursive: true })

let session = null
try {
  session = await launchWeave({ userData: path.join(sandbox, 'userdata'), prepareDirs: [folder] })
  const page = session.win
  await page.waitForTimeout(1800)

  const address = page.locator('.location__input').first()
  const go = async (target) => {
    await address.click()
    await address.fill(target)
    await address.press('Enter')
    await page.waitForTimeout(1200)
  }
  const rowCount = () => page.locator('.filerow').count()
  const scrollTop = () => page.evaluate(() => document.querySelector('.pane__body')?.scrollTop ?? 0)

  /* ---- 1. 外部改动要自己反映出来（资源管理器的经典缺陷）---- */
  await go(folder)
  const before = await rowCount()
  fs.writeFileSync(path.join(folder, 'added-outside.txt'), 'x')
  await page.waitForTimeout(1200)
  check('外部新建文件后列表自动更新（不需要按 F5）', (await rowCount()) === before + 1, `${before} -> ${await rowCount()}`)

  fs.rmSync(path.join(folder, 'added-outside.txt'))
  await page.waitForTimeout(1200)
  check('外部删除文件后列表自动更新', (await rowCount()) === before, `${await rowCount()} / 期望 ${before}`)

  /* ---- 2. 列表顺序：文件夹在前，名字自然序 ---- */
  const order = await page.evaluate(() =>
    [...document.querySelectorAll('.filerow')].slice(0, 3).map((row) => row.getAttribute('data-path') ?? ''),
  )
  check('文件夹排在文件前面', order[0]?.endsWith('sub') === true, JSON.stringify(order.map((p) => p.split(/[\\/]/).pop())))

  /* ---- 3. 键盘：点选之后 Enter 能打开（Total Commander 的基本功）---- */
  await page.locator('.filerow').first().click()
  await page.waitForTimeout(300)
  const focused = await page.evaluate(() => document.activeElement?.tagName ?? '')
  check('点击行后焦点落在列表上（键盘才有落点）', focused === 'DIV', focused)

  await page.keyboard.press('Enter')
  await page.waitForTimeout(1000)
  check('Enter 打开选中的文件夹', (await address.inputValue()).endsWith('sub'), await address.inputValue())

  /* ---- 4. 键盘：方向键移动选择 ---- */
  await go(folder)
  await page.locator('.filerow').first().click()
  await page.waitForTimeout(250)
  const firstSelected = await page.evaluate(() => document.querySelector('.filerow--selected')?.getAttribute('data-path') ?? '')
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(300)
  const movedSelected = await page.evaluate(() => document.querySelector('.filerow--selected')?.getAttribute('data-path') ?? '')
  check('↓ 键把选择移到下一项', movedSelected !== firstSelected && movedSelected !== '', `${path.basename(firstSelected)} -> ${path.basename(movedSelected)}`)

  await page.keyboard.press('ArrowUp')
  await page.waitForTimeout(300)
  check(
    '↑ 键把选择移回上一项',
    (await page.evaluate(() => document.querySelector('.filerow--selected')?.getAttribute('data-path') ?? '')) === firstSelected,
  )

  /* ---- 5. 滚动位置：离开再回来要能找回（Nextcloud #53031）---- */
  await go(folder)
  await page.evaluate(() => {
    const body = document.querySelector('.pane__body')
    if (body) body.scrollTop = 120
  })
  await page.waitForTimeout(600)
  const savedScroll = await scrollTop()
  check('能滚动列表（前置条件）', savedScroll > 0, String(savedScroll))

  await go(path.join(folder, 'sub'))
  await go(folder)
  await page.waitForTimeout(600)
  check('回到同一目录时恢复滚动位置', (await scrollTop()) === savedScroll, `${savedScroll} -> ${await scrollTop()}`)

  /* ---- 6. 目录被删：如实说"读不到"，不能谎报"空目录"---- */
  const doomed = path.join(sandbox, 'doomed')
  fs.mkdirSync(doomed, { recursive: true })
  await go(doomed)
  await page.waitForTimeout(600)
  fs.rmSync(doomed, { recursive: true, force: true })
  await page.waitForTimeout(1500)
  const bodyText = (await page.locator('.pane__body').first().innerText().catch(() => '')).replace(/\s+/g, ' ')
  check('目录被外部删除后如实报错', /无法读取|ENOENT/.test(bodyText), bodyText.slice(0, 50))
  check('目录被删除后不再谎报"空目录"', !/空目录/.test(bodyText), bodyText.slice(0, 50))
} catch (error) {
  check('浏览交互验收跑通（没有中途抛异常）', false, String(error?.message ?? error))
} finally {
  if (session) await session.close()
  fs.rmSync(sandbox, { recursive: true, force: true })
}

finish('browse ux checks')
