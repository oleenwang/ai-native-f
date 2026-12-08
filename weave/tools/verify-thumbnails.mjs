// Acceptance for real thumbnails and content-view summaries (task-25).
//
// The complaint behind this task was concrete: the photo wall and the icon grid
// painted CSS gradients, so a folder of photos looked like a folder of coloured
// rectangles, and the content view repeated "类型 · 路径" instead of showing the
// file. The checks below therefore ask three questions:
//
//   1. does the backend produce real image bytes, with a cache that cannot go
//      stale when the file changes, and does it refuse what it must refuse
//      (non-images, out-of-allowlist paths, oversized files)?
//   2. do the three views actually show those bytes, next to a placeholder that
//      does not move when they arrive?
//   3. does the content view show real text and real image metadata?
//
// Everything runs against the real Electron window over CDP, the same way
// verify-electron.mjs does, because the thumbnail path only exists there.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { removeDirWithRetry } from './test-utils.mjs'
import { userDataPath } from './suite-env.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const distIndex = path.join(weaveRoot, 'dist', 'index.html')
const outDir = path.join(weaveRoot, 'shots')
const PORT = Number(process.env.WEAVE_THUMBNAIL_PORT ?? 9467)

fs.mkdirSync(outDir, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

/* ---------------------------------------------------------------------------
 * A real PNG built from scratch
 *
 * The fixture has to be decodable by the OS codec inside Electron, so it needs
 * valid CRCs (a header-only stub would satisfy our own metadata parser but not
 * nativeImage). zlib gives the IDAT bytes; the CRC table is four lines.
 * ------------------------------------------------------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value
  }
  return table
})()

function crc32(buffer) {
  let crc = -1
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ -1) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** A width × height PNG with a deterministic diagonal gradient. */
function makePng(width, height, phase = 0) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type: truecolour

  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    raw[row] = 0 // filter: none
    for (let x = 0; x < width; x += 1) {
      const at = row + 1 + x * 3
      raw[at] = (x * 4 + phase) & 0xff
      raw[at + 1] = (y * 4 + phase) & 0xff
      raw[at + 2] = 200
    }
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** A JPEG header carrying a real EXIF APP1 segment (no image data needed). */
function makeExifJpeg(width, height) {
  const le = (value, bytes) => {
    const buffer = Buffer.alloc(bytes)
    if (bytes === 2) buffer.writeUInt16LE(value)
    else buffer.writeUInt32LE(value)
    return buffer
  }
  const entry = (tag, type, count, value) => {
    const buffer = Buffer.alloc(12)
    buffer.writeUInt16LE(tag, 0)
    buffer.writeUInt16LE(type, 2)
    buffer.writeUInt32LE(count, 4)
    if (Buffer.isBuffer(value)) value.copy(buffer, 8)
    else if (type === 3) buffer.writeUInt16LE(value, 8)
    else buffer.writeUInt32LE(value, 8)
    return buffer
  }
  const rational = (numerator, denominator) => Buffer.concat([le(numerator, 4), le(denominator, 4)])

  const ifd0Offset = 8
  const make = Buffer.from('Canon\0', 'latin1')
  const model = Buffer.from('Canon EOS R5\0', 'latin1')
  const ifd0Size = 2 + 3 * 12 + 4
  const exifIfdOffset = ifd0Offset + ifd0Size + make.length + model.length
  const exifCount = 4
  const exifIfdSize = 2 + exifCount * 12 + 4
  const dateTime = Buffer.from('2026:11:30 12:34:56\0', 'latin1')
  const dateTimeOffset = exifIfdOffset + exifIfdSize
  const rationalsOffset = dateTimeOffset + dateTime.length

  const tiff = Buffer.concat([
    Buffer.from('II', 'latin1'),
    le(42, 2),
    le(ifd0Offset, 4),
    le(3, 2),
    entry(0x010f, 2, make.length, le(ifd0Offset + ifd0Size, 4)),
    entry(0x0110, 2, model.length, le(ifd0Offset + ifd0Size + make.length, 4)),
    entry(0x8769, 4, 1, le(exifIfdOffset, 4)),
    le(0, 4),
    make,
    model,
    le(exifCount, 2),
    entry(0x829d, 5, 1, le(rationalsOffset, 4)),
    entry(0x829a, 5, 1, le(rationalsOffset + 8, 4)),
    entry(0x8827, 3, 1, 400),
    entry(0x9003, 2, dateTime.length, le(dateTimeOffset, 4)),
    le(0, 4),
    dateTime,
    rational(28, 10),
    rational(1, 250),
  ])

  const app1Payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const app1Length = Buffer.alloc(2)
  app1Length.writeUInt16BE(app1Payload.length + 2)

  const sof = Buffer.alloc(19)
  sof[0] = 0xff
  sof[1] = 0xc0
  sof.writeUInt16BE(17, 2)
  sof[4] = 8
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  sof[9] = 3

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe1]),
    app1Length,
    app1Payload,
    sof,
    Buffer.from([0xff, 0xda, 0x00, 0x02]),
    Buffer.from([0xff, 0xd9]),
  ])
}

/* ---- Electron launcher (same shape as verify-locationbar.mjs) ------------ */

function httpJson(urlPath) {
  return new Promise((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${PORT}${urlPath}`, { timeout: 3000 }, (response) => {
      let body = ''
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch (error) {
          reject(error)
        }
      })
    })
    request.on('error', reject)
    request.on('timeout', () => {
      request.destroy()
      reject(new Error('timeout'))
    })
  })
}

async function waitForDevTools(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const version = await httpJson('/json/version')
      if (version.webSocketDebuggerUrl) return version
    } catch {
      /* endpoint not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error('devtools endpoint did not come up')
}

/** Poll `read` until `ok(value)` or the timeout expires. */
async function until(read, ok, timeoutMs = 10000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  let value
  while (Date.now() < deadline) {
    value = await read()
    if (ok(value)) return value
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return value
}

function normalizePath(value) {
  return String(value ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

async function main() {
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)
  if (!fs.existsSync(distIndex)) {
    throw new Error(`dist missing. Run: node node_modules/vite/bin/vite.js build`)
  }

  // Under shots/ so a leftover directory can never become an untracked file;
  // shots/ is build output and already ignored.
  const userData = userDataPath(outDir, '.thumbnails-userdata')
  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  const fixture = path.join(userData, 'gallery')
  fs.mkdirSync(fixture, { recursive: true })

  const photoPath = path.join(fixture, 'photo.png')
  fs.writeFileSync(photoPath, makePng(100, 60))
  const shotPath = path.join(fixture, 'a-shoot.jpg')
  fs.writeFileSync(shotPath, makeExifJpeg(6000, 4000))
  // The content view reads the first two lines; the third must not leak in.
  fs.writeFileSync(
    path.join(fixture, 'notes.md'),
    '# 缩略图验收\n第二行内容，用来验证摘要取前两行。\n第三行不应该出现在摘要里。\n',
    'utf8',
  )
  fs.writeFileSync(path.join(fixture, 'blob.bin'), Buffer.from([0, 1, 2, 3, 4, 5]))
  // A file over the 20MB ceiling: the service must refuse without decoding.
  const hugePath = path.join(fixture, 'huge.png')
  fs.writeFileSync(hugePath, Buffer.alloc(21 * 1024 * 1024, 7))

  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData, WEAVE_MCP: '0' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE

  const child = spawn(electronExe, [mainEntry, `--remote-debugging-port=${PORT}`], {
    cwd: weaveRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (data) => {
    const text = data.toString()
    if (text.includes('Error')) process.stdout.write(`  [main] ${text}`)
  })
  child.stderr.on('data', (data) => {
    const text = data.toString()
    if (/Error|error/i.test(text) && !/cache/i.test(text)) process.stderr.write(`  [main:err] ${text}`)
  })

  let browser
  try {
    const version = await waitForDevTools()
    console.log(`  devtools up: ${version.Browser}`)

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
    let page = null
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && !page) {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (candidate.url().includes('dist/index.html')) {
            page = candidate
            break
          }
        }
      }
      if (!page) await new Promise((resolve) => setTimeout(resolve, 300))
    }
    check('Electron window loads the built UI', Boolean(page), page ? page.url().slice(-40) : 'no page')
    if (!page) throw new Error('main window not found')
    await page.waitForTimeout(800)

    /* ---- 1. backend: real thumbnails ---------------------------------- */

    const first = await page.evaluate(
      async ({ file, maxSize }) => window.weave.fs.thumbnail(file, maxSize),
      { file: photoPath, maxSize: 64 },
    )
    check(
      '图片返回真实缩略图 dataUrl',
      first.ok === true && typeof first.dataUrl === 'string' && first.dataUrl.startsWith('data:image/png;base64,'),
      first.ok ? `${first.dataUrl.slice(0, 24)}… (${first.dataUrl.length} chars)` : first.error,
    )
    check(
      '缩略图长边不超过请求尺寸',
      first.ok === true && first.width <= 64 && first.height <= 64 && first.width > 0 && first.height > 0,
      `${first.width}×${first.height} for maxSize=64`,
    )
    check(
      '首次调用是真实解码（cached=false）',
      first.cached === false,
      `cached=${first.cached}`,
    )
    check(
      '缩略图带回原图尺寸（100 × 60）',
      first.sourceWidth === 100 && first.sourceHeight === 60,
      `${first.sourceWidth}×${first.sourceHeight}`,
    )

    const second = await page.evaluate(
      async ({ file, maxSize }) => window.weave.fs.thumbnail(file, maxSize),
      { file: photoPath, maxSize: 64 },
    )
    check(
      '同一文件第二次命中缓存（cached=true，字节相同）',
      second.ok === true && second.cached === true && second.dataUrl === first.dataUrl,
      `cached=${second.cached}, same=${second.dataUrl === first.dataUrl}`,
    )

    // Change the pixels and bump mtime: the old thumbnail must not come back.
    const changedPath = path.join(fixture, 'changed.png')
    fs.writeFileSync(changedPath, makePng(40, 20, 0))
    const before = await page.evaluate(async (file) => window.weave.fs.thumbnail(file, 64), changedPath)
    fs.writeFileSync(changedPath, makePng(40, 20, 120))
    const bumped = new Date(Date.now() + 4000)
    fs.utimesSync(changedPath, bumped, bumped)
    const after = await page.evaluate(async (file) => window.weave.fs.thumbnail(file, 64), changedPath)
    check(
      '改图后缓存失效（mtime 变化 → 重新生成）',
      before.ok === true && after.ok === true && after.cached === false && after.dataUrl !== before.dataUrl,
      `cached=${after.cached}, changed=${after.dataUrl !== before.dataUrl}`,
    )

    const markdown = await page.evaluate(async (file) => window.weave.fs.thumbnail(file), path.join(fixture, 'notes.md'))
    check(
      '.md 返回 not-an-image',
      markdown.ok === false && markdown.reason === 'not-an-image',
      `${markdown.reason} · ${markdown.error}`,
    )
    const binary = await page.evaluate(async (file) => window.weave.fs.thumbnail(file), path.join(fixture, 'blob.bin'))
    check(
      '.bin 返回 not-an-image',
      binary.ok === false && binary.reason === 'not-an-image',
      `${binary.reason} · ${binary.error}`,
    )
    const huge = await page.evaluate(async (file) => window.weave.fs.thumbnail(file), hugePath)
    check(
      '超过 20MB 的文件直接跳过',
      huge.ok === false && huge.reason === 'too-large',
      `${huge.reason} · ${huge.error}`,
    )
    const escape = await page.evaluate(
      async () => window.weave.fs.thumbnail('Z:\\definitely-not-allowed\\photo.png'),
    )
    check(
      '越界路径被 fsService.resolveSafe 拒绝',
      escape.ok === false && escape.reason === 'not-allowed',
      `${escape.reason} · ${escape.error}`,
    )
    const missing = await page.evaluate(
      async (file) => window.weave.fs.thumbnail(file),
      path.join(fixture, 'no-such-image.png'),
    )
    check(
      '不存在的图片返回失败而不是异常',
      missing.ok === false && typeof missing.error === 'string',
      `${missing.reason} · ${missing.error}`,
    )

    /* ---- 2. backend: metadata for the content view -------------------- */

    const pngInfo = await page.evaluate(async (file) => window.weave.fs.imageInfo(file), photoPath)
    check(
      'PNG 元信息读出真实尺寸',
      pngInfo.ok === true && pngInfo.width === 100 && pngInfo.height === 60 && /100 × 60/.test(pngInfo.summary),
      pngInfo.summary,
    )
    const jpegInfo = await page.evaluate(async (file) => window.weave.fs.imageInfo(file), shotPath)
    check(
      'JPEG 元信息读出尺寸与 EXIF 摘要',
      jpegInfo.ok === true &&
        jpegInfo.width === 6000 &&
        jpegInfo.height === 4000 &&
        /f\/2\.8/.test(jpegInfo.summary) &&
        /1\/250s/.test(jpegInfo.summary) &&
        /ISO 400/.test(jpegInfo.summary) &&
        /Canon EOS R5/.test(jpegInfo.summary),
      jpegInfo.summary,
    )
    const mdInfo = await page.evaluate(async (file) => window.weave.fs.imageInfo(file), path.join(fixture, 'notes.md'))
    check(
      '元信息对非图片返回 not-an-image',
      mdInfo.ok === false && mdInfo.reason === 'not-an-image',
      `${mdInfo.reason} · ${mdInfo.error}`,
    )

    const stats = await page.evaluate(async (dir) => window.weave.fs.thumbnail(dir, 64), fixture)
    check(
      '目录路径不当作图片处理',
      stats.ok === false && stats.reason === 'not-an-image',
      `${stats.reason} · ${stats.error}`,
    )

    /* ---- 3. UI: the three views show the bytes ------------------------ */

    await page.locator('.location__input').first().click()
    await page.locator('.location__input').first().fill(fixture)
    await page.locator('.location__input').first().press('Enter')
    await until(
      async () => page.locator('.filerow__name').allTextContents(),
      (names) => names.includes('photo.png'),
      10000,
    )
    const paneTitle = await page.locator('.location__input').first().inputValue().catch(() => null)
    check('导航到缩略图夹具目录', normalizePath(paneTitle) === normalizePath(fixture), String(paneTitle))

    // --- photo wall ---
    await page.locator('[data-view-mode="wall"]').first().click()
    await page.waitForTimeout(300)

    // Measure the wall before and after the bytes arrive: the tiles reserve
    // their 108px slot, so a late thumbnail must not change the grid height.
    const wallBoxBefore = await page.evaluate(() => {
      const body = document.querySelector('.pane__body')
      return body ? Math.round(body.scrollHeight) : 0
    })
    const readyCount = await until(
      async () => page.locator('.pane__body [data-thumb="ready"]').count(),
      (count) => count >= 1,
      15000,
    )
    /* 等到图片**真的解码完**，而不是只等 data-thumb="ready"。
     *
     * 这是这个套件唯一的 flake 来源：data-thumb="ready" 只说明 src 赋给了
     * <img>，协议加载 + 解码是异步的。整机负载高的时候（回归里它前面已经
     * 跑过十几个套件），读到的 complete 还是 false、naturalWidth 还是 0，
     * 断言就红了——而产品其实没问题。
     *
     * 判据应该盯"用户能看见图"，所以这里轮询到 naturalWidth>0 为止。 */
    const wallImage = await until(
      async () =>
        page.evaluate(() => {
          const tile = document.querySelector('.pane__body [data-thumb="ready"] img')
          return {
            count: document.querySelectorAll('.pane__body [data-thumb="ready"]').length,
            src: tile?.getAttribute('src')?.slice(0, 24) ?? null,
            complete: tile?.complete ?? false,
            naturalWidth: tile?.naturalWidth ?? 0,
            naturalHeight: tile?.naturalHeight ?? 0,
          }
        }),
      (value) => value.complete === true && value.naturalWidth > 0,
      15000,
    )
    check(
      '照片墙渲染真实缩略图（协议流式，不是 base64 过 IPC）',
      readyCount >= 1 &&
        wallImage.count >= 1 &&
        String(wallImage.src).startsWith('weave-thumb://') &&
        wallImage.complete === true &&
        wallImage.naturalWidth > 0 &&
        wallImage.naturalHeight > 0,
      `${wallImage.count} ready · ${wallImage.naturalWidth}×${wallImage.naturalHeight}px · ${String(wallImage.src).slice(0, 22)}`,
    )
    const binaryCard = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.pane__body [data-file-path]')]
      const card = cards.find((element) => /blob\.bin$/.test(element.getAttribute('data-file-path') ?? ''))
      return {
        found: Boolean(card),
        state: card?.querySelector('[data-thumb]')?.getAttribute('data-thumb') ?? null,
        images: card?.querySelectorAll('img').length ?? 0,
      }
    })
    check(
      '非图片在照片墙保持占位块（没有 img）',
      binaryCard.found && binaryCard.state === 'none' && binaryCard.images === 0,
      `blob.bin → data-thumb="${binaryCard.state}", img=${binaryCard.images}`,
    )

    const wallBoxAfter = await page.evaluate(() => {
      const body = document.querySelector('.pane__body')
      return body ? Math.round(body.scrollHeight) : 0
    })
    check(
      '缩略图到达不改变照片墙布局（无跳动）',
      wallBoxBefore === wallBoxAfter,
      `scrollHeight ${wallBoxBefore} → ${wallBoxAfter}`,
    )

    // --- icon grid ---
    await page.locator('[data-view-mode="icons"]').first().click()
    await page.waitForTimeout(300)
    const iconReady = await until(
      async () => page.locator('.pane__body [data-thumb="ready"]').count(),
      (count) => count >= 1,
      15000,
    )
    check('图标视图复用真实缩略图', iconReady >= 1, `${iconReady} ready tiles`)

    // --- content view ---
    await page.locator('[data-view-mode="content"]').first().click()
    await page.waitForTimeout(300)
    // Summaries are read lazily (IntersectionObserver), so a row below the fold
    // legitimately has no summary yet. The gallery holds six entries and the
    // image row is last, so scroll it into view first — the old assertion never
    // did, and only passed because the pane happened to be tall enough.
    await page
      .locator('.pane__body [role="option"]', { has: page.locator('[data-file-path$="photo.png"]') })
      .first()
      .scrollIntoViewIfNeeded()
      .catch(async () => {
        await page.evaluate(() => {
          const row = [...document.querySelectorAll('.pane__body [role="option"]')].find((r) =>
            /photo\.png$/.test(r.getAttribute('data-file-path') ?? ''),
          )
          row?.scrollIntoView({ block: 'center' })
        })
      })
    const realRows = await until(
      async () =>
        page.evaluate(() => {
          const wanted = [/notes\.md$/, /photo\.png$/]
          let ready = 0
          for (const row of document.querySelectorAll('.pane__body [role="option"]')) {
            const filePath = row.getAttribute('data-file-path') ?? ''
            if (!wanted.some((re) => re.test(filePath))) continue
            if (row.getAttribute('data-summary') === 'real') ready += 1
          }
          return ready
        }),
      (count) => count >= 2,
      15000,
    )
    const contentState = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.pane__body [role="option"]')]
      const text = rows.find((row) => /notes\.md$/.test(row.getAttribute('data-file-path') ?? ''))?.textContent ?? ''
      const imageRow =
        rows.find((row) => /photo\.png$/.test(row.getAttribute('data-file-path') ?? ''))?.textContent ?? ''
      return {
        text,
        imageRow,
        heights: [...new Set(rows.map((row) => Math.round(row.getBoundingClientRect().height)))],
        summaries: rows.map((row) => row.getAttribute('data-summary')),
      }
    })
    check('内容视图显示文本文件的前两行真实内容', /缩略图验收/.test(contentState.text), contentState.text.replace(/\s+/g, ' ').slice(0, 80))
    check(
      '内容视图摘要只取前两行（不含第三行）',
      !/第三行不应该出现/.test(contentState.text),
      contentState.text.replace(/\s+/g, ' ').slice(0, 100),
    )
    check(
      '内容视图图片行显示真实尺寸',
      /100 × 60/.test(contentState.imageRow),
      contentState.imageRow.replace(/\s+/g, ' ').slice(0, 80),
    )
    check(
      '摘要到达后所有行高一致（无布局跳动）',
      contentState.heights.length === 1 && realRows >= 1,
      `heights=${contentState.heights.join(',')} realRows=${realRows}`,
    )
    check(
      '非文本/非图片行保留类型描述（不伪造内容）',
      contentState.summaries.includes('placeholder') && !/第三行/.test(contentState.text),
      `rows=${contentState.summaries.length} placeholder=${contentState.summaries.filter((s) => s === 'placeholder').length}`,
    )

    await page.screenshot({ path: path.join(outDir, '31-thumbnails-content.png') })
    await page.locator('[data-view-mode="wall"]').first().click()
    await page.waitForTimeout(600)
    await page.screenshot({ path: path.join(outDir, '32-thumbnails-wall.png') })
  } finally {
    if (browser) await browser.close().catch(() => {})
    child.kill()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    try {
      removeDirWithRetry(userData)
    } catch {
      /* a locked file is harmless: the next run clears it first */
    }
  }

  const passed = results.filter((result) => result.ok).length
  console.log(`\n${passed}/${results.length} thumbnail checks passed`)
  fs.writeFileSync(
    path.join(outDir, 'thumbnail-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('thumbnail verification FAILED: ' + (error?.message ?? error))
  process.exit(1)
})
