import { launchWeave } from './electron-fixture.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

function makePng(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0
    for (let x = 0; x < w; x += 1) {
      const o = y * (w * 3 + 1) + 1 + x * 3
      raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2]
    }
  }
  const chunk = (t, d) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(d.length)
    const td = Buffer.concat([Buffer.from(t), d])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-'))
fs.writeFileSync(path.join(dir, '合同-2024.pdf'), 'x'.repeat(24000))
fs.writeFileSync(path.join(dir, '城市夜景.png'), makePng(120, 80, [40, 60, 120]))
fs.writeFileSync(path.join(dir, '设计稿-v3.png'), makePng(90, 90, [200, 90, 60]))
fs.writeFileSync(path.join(dir, '项目说明.md'), '# 说明\n内容\n')
fs.writeFileSync(path.join(dir, '报表.xlsx'), 'x'.repeat(5000))
fs.mkdirSync(path.join(dir, '旧版归档'), { recursive: true })

const s = await launchWeave()
const p = s.win
await p.waitForTimeout(2800)
const addr = p.locator('.location__input').first()
await addr.click(); await addr.fill(dir); await addr.press('Enter')
await p.waitForTimeout(1400)

const out = path.resolve('shots')
fs.mkdirSync(out, { recursive: true })
await p.screenshot({ path: path.join(out, 'now-detail.png') })

// 检查设计系统实况
const audit = await p.evaluate(() => {
  const cs = (sel, prop) => {
    const el = document.querySelector(sel)
    return el ? getComputedStyle(el)[prop] : null
  }
  const root = getComputedStyle(document.documentElement)
  const tokens = {}
  for (const name of ['--wg-bg', '--wg-bg-raised', '--wg-bg-sunken', '--wg-border', '--wg-border-strong', '--wg-text', '--wg-text-muted', '--wg-text-faint', '--wg-accent', '--wg-accent-soft', '--wg-radius-sm', '--wg-radius-lg', '--wg-font', '--wg-shadow']) {
    tokens[name] = root.getPropertyValue(name).trim() || '(未定义)'
  }
  // 所有出现过的字号
  const sizes = new Set()
  const weights = new Set()
  const radii = new Set()
  for (const el of document.querySelectorAll('*')) {
    const c = getComputedStyle(el)
    if (el.children.length === 0 && el.textContent?.trim()) {
      sizes.add(c.fontSize)
      weights.add(c.fontWeight)
    }
    if (c.borderRadius && c.borderRadius !== '0px') radii.add(c.borderRadius)
  }
  return {
    tokens,
    fontSizes: [...sizes].sort((a, b) => parseFloat(a) - parseFloat(b)),
    fontWeights: [...weights].sort(),
    radii: [...radii].sort(),
    bodyFont: cs('body', 'fontFamily'),
    rowHeight: cs('.filerow', 'height'),
    // 图标是不是文字字符
    iconTexts: [...document.querySelectorAll('.iconbtn, .titlebar__git span')].map((e) => e.textContent?.trim()).filter(Boolean).slice(0, 12),
  }
})
console.log(JSON.stringify(audit, null, 1))
await s.close()
fs.rmSync(dir, { recursive: true, force: true })
