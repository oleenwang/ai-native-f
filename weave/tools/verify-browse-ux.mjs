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
  /* ---- 7. 导航快捷键：后退 / 前进 / 上一级 ----
   *
   * 这三个曾经**从来没生效过**：快捷键表里写的是 `Ctrl+←`（箭头字符），
   * 而事件归一化生成的是 `Ctrl+ArrowLeft`，永远匹配不上，按下去只是"没反应"。
   * 不会报错，所以只能靠测试发现。 */
  await go(folder)
  await page.locator('.filerow', { hasText: 'sub' }).first().dblclick()
  await page.waitForTimeout(1000)
  check('双击进入子目录（前置条件）', (await address.inputValue()).endsWith('sub'))

  await page.keyboard.press('Control+ArrowLeft')
  await page.waitForTimeout(900)
  check('Ctrl+← 后退', (await address.inputValue()) === folder, await address.inputValue())

  await page.keyboard.press('Control+ArrowRight')
  await page.waitForTimeout(900)
  check('Ctrl+→ 前进', (await address.inputValue()).endsWith('sub'), await address.inputValue())

  await page.keyboard.press('Alt+ArrowUp')
  await page.waitForTimeout(900)
  check('Alt+↑ 上一级', (await address.inputValue()) === folder, await address.inputValue())

  /* ---- 8. 不同类型的文件要在视觉上能区分 ----
   *
   * 之前所有非文件夹都用同一个灰色，一整屏文件是同一片灰，扫不出来。
   * 这里断言"不同类别拿到的颜色不同"，而不是断言某个具体色值（那会锁死设计）。 */
  {
    const types = path.join(sandbox, 'types')
    fs.mkdirSync(types, { recursive: true })
    fs.writeFileSync(path.join(types, 'photo.png'), 'x')
    fs.writeFileSync(path.join(types, 'main.py'), 'x')
    fs.writeFileSync(path.join(types, 'data.csv'), 'x')
    fs.writeFileSync(path.join(types, 'bundle.zip'), 'x')
    fs.mkdirSync(path.join(types, 'folder'), { recursive: true })
    await go(types)
    await page.waitForTimeout(900)

    const visuals = await page.evaluate(() =>
      [...document.querySelectorAll('.filerow')].map((row) => ({
        name: row.querySelector('.filerow__name')?.textContent?.trim() ?? '',
        color: (row.querySelector('.filerow__icon'))?.style.color ?? '',
        chip: Boolean(row.querySelector('.filerow__icon')),
      })),
    )
    const colorOf = (name) => visuals.find((item) => item.name.includes(name))?.color ?? ''
    const colors = ['photo.png', 'main.py', 'data.csv', 'bundle.zip', 'folder'].map(colorOf)
    check('五种类型的图标都有颜色', colors.every((color) => color !== ''), JSON.stringify(colors))
    check('不同类别的颜色互不相同', new Set(colors).size === colors.length, `${new Set(colors).size}/${colors.length} 种`)
  }
  /* ---- 9. 照片墙在"全是文件夹"的目录上也要能读 ----
   *
   * 照片墙是给媒体用的视图，但用户会拿它看普通目录。之前所有非媒体项都是
   * 同一个深灰 + 同一个灰色字形，一整屏完全一样。 */
  {
    const wallDir = path.join(sandbox, 'wall-types')
    fs.mkdirSync(wallDir, { recursive: true })
    for (const name of ['项目资料', '截图', '素材库']) fs.mkdirSync(path.join(wallDir, name), { recursive: true })
    fs.writeFileSync(path.join(wallDir, 'bundle.zip'), 'x')
    fs.writeFileSync(path.join(wallDir, 'main.py'), 'x')
    await go(wallDir)
    await page.locator('[data-view-mode="wall"]').first().click()
    await page.waitForTimeout(1000)
    const wallColors = await page.evaluate(() =>
      [...document.querySelectorAll('[role="option"]')].map((tile) => {
        const box = tile.querySelector('div')
        return { name: tile.textContent?.trim().slice(0, 10) ?? '', color: box ? getComputedStyle(box).color : '' }
      }),
    )
    check('照片墙渲染出瓦片', wallColors.length >= 5, String(wallColors.length))
    const distinct = new Set(wallColors.map((item) => item.color))
    check('照片墙里不同类别颜色不同（文件夹 / 压缩包 / 代码）', distinct.size >= 3, `${distinct.size} 种颜色`)
  }
  /* ---- 10. 目录内拼音过滤 ----
   *
   * Pulse 的招牌能力："在当前文件夹里输入 sh，也能筛出「品牌设计」"。
   * 中文文件名用拼音找是普遍习惯，但屏幕上写的是汉字，纯子串匹配找不到。 */
  {
    const pyDir = path.join(sandbox, 'pinyin')
    fs.mkdirSync(pyDir, { recursive: true })
    for (const name of ['城市夜景.png', '山湖晨雾.md', '品牌设计.txt', 'readme.md']) {
      fs.writeFileSync(path.join(pyDir, name), 'x')
    }
    await go(pyDir)
    const total = await rowCount()
    check('过滤前列出全部', total === 4, String(total))

    await page.keyboard.press('Control+f')
    await page.waitForTimeout(400)
    check('Ctrl+F 打开过滤框', (await page.locator('.pane__filter-input').count()) === 1)

    await page.locator('.pane__filter-input').fill('sh')
    await page.waitForTimeout(400)
    const shNames = await page.evaluate(() =>
      [...document.querySelectorAll('.filerow__name')].map((el) => el.textContent?.trim() ?? ''),
    )
    check('拼音 sh 命中含 sh 的中文名', shNames.includes('品牌设计.txt') && shNames.includes('山湖晨雾.md'), JSON.stringify(shNames))
    check('拼音 sh 不会把无关文件带进来', !shNames.includes('readme.md'), JSON.stringify(shNames))

    await page.locator('.pane__filter-input').fill('csyj')
    await page.waitForTimeout(400)
    const csyjNames = await page.evaluate(() =>
      [...document.querySelectorAll('.filerow__name')].map((el) => el.textContent?.trim() ?? ''),
    )
    check('声母 csyj 精确命中「城市夜景」', csyjNames.length === 1 && csyjNames[0] === '城市夜景.png', JSON.stringify(csyjNames))

    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
    check('Esc 关闭过滤并恢复全部', (await rowCount()) === 4, String(await rowCount()))
  }
} catch (error) {
  check('浏览交互验收跑通（没有中途抛异常）', false, String(error?.message ?? error))
} finally {
  if (session) await session.close()
  fs.rmSync(sandbox, { recursive: true, force: true })
}

finish('browse ux checks')
