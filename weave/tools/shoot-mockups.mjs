// 给 mockup 截图，用于自查视觉效果。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const here = path.dirname(fileURLToPath(import.meta.url))
const mockupDir = path.join(here, '..', 'mockups')
const outDir = path.join(here, 'shots')
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'

const PAGES = [
  ['index.html', 'mockup-0-index'],
  ['mockup-1-main.html', 'mockup-1-main'],
  ['mockup-2-views.html', 'mockup-2-detail'],
  ['mockup-3-assistant.html', 'mockup-3-assistant'],
  ['mockup-4-search.html', 'mockup-4-search'],
  ['mockup-5-settings.html', 'mockup-5-settings'],
  ['mockup-6-sidebar.html', 'mockup-6-sidebar'],
]

const toUrl = (file) => 'file:///' + path.join(mockupDir, file).split(path.sep).join('/')

async function main() {
  fs.mkdirSync(outDir, { recursive: true })
  const browser = await chromium.launch({ executablePath: CHROME, headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })

  for (const [file, name] of PAGES) {
    await page.goto(toUrl(file), { waitUntil: 'load' })
    await page.waitForTimeout(350)
    await page.screenshot({ path: path.join(outDir, `${name}.png`) })
    console.log(`ok ${name}`)
  }

  // 视图页额外截三个
  await page.goto(toUrl('mockup-2-views.html'), { waitUntil: 'load' })
  for (const [key, name] of [
    ['icons', 'mockup-2-icons'],
    ['content', 'mockup-2-content'],
    ['wall', 'mockup-2-wall'],
  ]) {
    await page.click(`.seg__btn[data-v="${key}"]`)
    await page.waitForTimeout(250)
    await page.screenshot({ path: path.join(outDir, `${name}.png`) })
    console.log(`ok ${name}`)
  }

  await browser.close()
  console.log(`\n目录：${outDir}`)
}

main().catch((error) => {
  console.error(`失败：${error.message}`)
  process.exit(1)
})
