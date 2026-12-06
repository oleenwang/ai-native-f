// 授权模型的 UI 段验收（被 verify-grants.mjs 动态引入）。
//
// 只测闸门本身，不真的删文件：App.tsx 里权限检查在 switch 之前，所以即使
// 动作因为"没有选中项"而失败，确认卡该不该出现依然可观测。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { pickPort, userDataPath } from './suite-env.mjs'
import { removeDirWithRetry } from './test-utils.mjs'

const PORT = pickPort(9411)

function probe() {
  return new Promise((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${PORT}/json/version`, { timeout: 1200 }, (res) => {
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function run({ check, weaveRoot }) {
  const userData = userDataPath(path.join(weaveRoot, 'tools'), '.grants-userdata')
  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.WEAVE_SHOW

  const child = spawn(electronExe, [path.join(weaveRoot, 'electron', 'main.cjs'), `--remote-debugging-port=${PORT}`], {
    cwd: weaveRoot,
    env: { ...env, WEAVE_SHOW: '1' },
    stdio: 'ignore',
  })

  let browser = null
  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        await probe()
        break
      } catch {
        await sleep(400)
      }
    }

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
    let page = null
    for (let attempt = 0; attempt < 40 && !page; attempt += 1) {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (candidate.url().includes('index.html')) page = candidate
        }
      }
      if (!page) await sleep(300)
    }
    if (!page) throw new Error('没找到应用页面')
    await page.waitForTimeout(2500)

    const hasConfirm = async () => (await page.locator('.confirm').count()) > 0
    const waitConfirm = async (timeout = 6000) => {
      for (let waited = 0; waited < timeout; waited += 200) {
        if (await hasConfirm()) return true
        await page.waitForTimeout(200)
      }
      return false
    }

    // 1) 第一次：闸门应该问。file.delete 属于 files 组，默认关闭。
    await page.evaluate(() => {
      void window.__weaveRunAction?.('file.delete', {})
    })
    check('files 组默认关闭时，删除动作会弹确认卡', await waitConfirm())

    const labels = await page.evaluate(() =>
      [...document.querySelectorAll('.confirm__actions button')].map((b) => b.textContent?.trim() ?? ''),
    )
    check(
      '确认卡给出「取消 / 只这一次 / 这个文件夹 30 分钟」三档',
      labels.some((l) => l.includes('取消')) &&
        labels.some((l) => l.includes('只这一次')) &&
        labels.some((l) => l.includes('30 分钟')),
      labels.join(' | '),
    )
    check(
      '「一直允许」只对允许的分组出现（files 组不给）',
      !labels.some((l) => l.includes('一直')),
      labels.join(' | '),
    )

    // 2) 选「这个文件夹 · 30 分钟」
    await page.locator('.confirm__actions button', { hasText: '30 分钟' }).first().click()
    await page.waitForTimeout(800)
    check('点完授权后确认卡关闭', (await hasConfirm()) === false)

    // 3) 再调一次：授权期内不该再问
    await page.evaluate(() => {
      void window.__weaveRunAction?.('file.delete', {})
    })
    let askedAgain = false
    for (let waited = 0; waited < 2500; waited += 250) {
      if (await hasConfirm()) {
        askedAgain = true
        break
      }
      await page.waitForTimeout(250)
    }
    check('授权生效后，同一目录的删除不再弹卡', askedAgain === false)

    // 4) 设置页能看到这条授权
    // 先把可能残留的遮罩清掉：确认卡的 scrim 会挡住设置页的点击。
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
    await page.evaluate(() => {
      void window.__weaveRunAction?.('app.settings', {})
    })
    for (let waited = 0; waited < 5000; waited += 200) {
      if ((await page.locator('.settings__body').count()) > 0) break
      await page.waitForTimeout(200)
    }
    check('设置页已打开', (await page.locator('.settings__body').count()) > 0)
    await page.locator('.settings__tab', { hasText: '权限' }).first().click()
    for (let waited = 0; waited < 5000; waited += 200) {
      if ((await page.locator('.settings__sectionhead').count()) > 0) break
      await page.waitForTimeout(200)
    }
    check(
      '权限页渲染出「临时授权」区块',
      (await page.locator('.settings__sectionhead').count()) > 0,
      (await page.locator('.settings__sectionhead').first().innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 40),
    )

    const grantRows = await page.locator('.settings__grant').count()
    check('设置 → 权限 里列出了这条临时授权', grantRows >= 1, `${grantRows} 条`)

    const grantText = await page.locator('.settings__grant').first().innerText().catch(() => '')
    check(
      '授权条目写清了分组、目录与剩余时间',
      /移动、重命名和删除|files/.test(grantText) && /还剩|即将过期|一直/.test(grantText),
      grantText.replace(/\s+/g, ' ').slice(0, 80),
    )

    // 5) 撤销后应该重新开始问
    await page.locator('.settings__grant button', { hasText: '撤销' }).first().click()
    await page.waitForTimeout(500)
    check('撤销后列表清空', (await page.locator('.settings__grant').count()) === 0)

    await page.keyboard.press('Escape')
    await page.waitForTimeout(500)

    await page.evaluate(() => {
      void window.__weaveRunAction?.('file.delete', {})
    })
    check('撤销后再删除，确认卡重新出现', await waitConfirm())

    // 收尾：把卡关掉，避免影响后续
    await page.locator('.confirm__actions button', { hasText: '取消' }).first().click().catch(() => {})
    await page.waitForTimeout(300)

    return true
  } finally {
    if (browser) await browser.close().catch(() => {})
    child.kill()
    await sleep(800)
    removeDirWithRetry(userData)
  }
}
