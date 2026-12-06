// Acceptance for the PDF / archive / video previews (task-27).
//
// The preview pane used to answer "这类文件原型不预览" for every binary format.
// This suite asks the three questions that task set out to answer:
//
//   1. does the backend measure these containers correctly with hand-written
//      parsing — page counts, ZIP central directories, MP4/WebM headers — and
//      does it refuse what it cannot read instead of guessing?
//   2. is the security rule kept: no local path ever reaches the renderer as a
//      `src`, and "open" goes through the OS after an allowlist re-check?
//   3. do the cards actually show real values in the running UI, and do they
//      degrade honestly when a file cannot be parsed?
//
// The fixtures are built from bytes in this file on purpose: a PDF with a real
// xref table, a ZIP with real CRCs, an MP4 with `moov/mvhd/tkhd` and a WebM with
// EBML `Info`/`Tracks`. Nothing is downloaded and no third-party library is used,
// so the checks keep working offline.
//
// The backend half runs in plain Node against the module; the rest drives the
// real Electron window over CDP, the same way verify-electron.mjs does.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { removeDirWithRetry } from './test-utils.mjs'
import { userDataPath } from './suite-env.mjs'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const electronExe = path.join(weaveRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const mainEntry = path.join(weaveRoot, 'electron', 'main.cjs')
const distIndex = path.join(weaveRoot, 'dist', 'index.html')
const outDir = path.join(weaveRoot, 'shots')
const PORT = Number(process.env.WEAVE_PREVIEW_PORT ?? 9469)

fs.mkdirSync(outDir, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

/* ===========================================================================
 * Fixtures
 * ========================================================================= */

/* ---- PDF ---------------------------------------------------------------- */

/** UTF-16BE with a BOM, which is how a PDF stores a non-Latin title. */
function pdfUtf16Hex(text) {
  const little = Buffer.from(text, 'utf16le')
  const big = Buffer.alloc(little.length)
  for (let index = 0; index < little.length; index += 2) {
    big[index] = little[index + 1]
    big[index + 1] = little[index]
  }
  return Buffer.concat([Buffer.from([0xfe, 0xff]), big]).toString('hex').toUpperCase()
}

/** A small but structurally valid PDF: catalog, page tree, pages, info, xref. */
function makePdf({ pages = 3, title = '', author = '' } = {}) {
  const objects = []
  const pageIds = Array.from({ length: pages }, (_, index) => 3 + index)
  const infoId = 3 + pages

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages} >>\nendobj\n`,
  )
  for (const id of pageIds) {
    objects.push(
      `${id} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> >>\nendobj\n`,
    )
  }
  const titlePart = title ? ` /Title <${pdfUtf16Hex(title)}>` : ''
  const authorPart = author ? ` /Author (${author})` : ''
  objects.push(`${infoId} 0 obj\n<<${titlePart}${authorPart} >>\nendobj\n`)

  let body = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'
  const offsets = [0]
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body, 'latin1'))
    body += object
  }
  const xrefAt = Buffer.byteLength(body, 'latin1')
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let index = 1; index <= objects.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`
  }
  body += xref
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

/* ---- ZIP ---------------------------------------------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value
  }
  return table
})()

function crc32(buffer) {
  let crc = -1
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

/** A ZIP with stored (method 0) entries; real CRCs so unzip tools accept it. */
function makeZip(files) {
  const locals = []
  const centrals = []
  let offset = 0

  for (const file of files) {
    const nameBuffer = Buffer.from(file.name, 'utf8')
    const data = file.dir ? Buffer.alloc(0) : Buffer.from(file.content ?? '', 'utf8')
    const crc = file.dir ? 0 : crc32(data)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0x0800, 6) // names are UTF-8
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(data.length, 18)
    localHeader.writeUInt32LE(data.length, 22)
    localHeader.writeUInt16LE(nameBuffer.length, 26)
    const local = Buffer.concat([localHeader, nameBuffer, data])
    locals.push(local)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuffer.length, 28)
    central.writeUInt32LE(file.dir ? 0x10 : 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([central, nameBuffer]))

    offset += local.length
  }

  const centralDirectory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, end])
}

/* ---- MP4 ---------------------------------------------------------------- */

function box(type, ...payloads) {
  const payload = Buffer.concat(payloads)
  const header = Buffer.alloc(8)
  header.writeUInt32BE(payload.length + 8, 0)
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, payload])
}

function u32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value >>> 0)
  return buffer
}

/** ftyp + moov(mvhd, trak(tkhd)) — the boxes the service measures. */
function makeMp4({ timescale = 1000, duration = 5000, width = 1280, height = 720 } = {}) {
  const identity = Buffer.alloc(36)
  identity.writeUInt32BE(0x00010000, 0)
  identity.writeUInt32BE(0x00010000, 16)
  identity.writeUInt32BE(0x40000000, 32)

  const ftyp = box(
    'ftyp',
    Buffer.from('isom', 'latin1'),
    u32(0x200),
    Buffer.from('isomiso2avc1mp41', 'latin1'),
  )
  const mvhd = box(
    'mvhd',
    u32(0), // version 0 + flags
    u32(0),
    u32(0),
    u32(timescale),
    u32(duration),
    u32(0x00010000),
    Buffer.from([0x01, 0x00]),
    Buffer.alloc(10),
    identity,
    Buffer.alloc(24),
    u32(2),
  )
  const tkhd = box(
    'tkhd',
    u32(7),
    u32(0),
    u32(0),
    u32(1),
    u32(0),
    u32(duration),
    Buffer.alloc(8), // reserved
    Buffer.alloc(8), // layer, alternate group, volume, reserved
    identity,
    u32(width * 65536), // 16.16 fixed point
    u32(height * 65536),
  )
  return Buffer.concat([ftyp, box('moov', mvhd, box('trak', tkhd))])
}

/* ---- WebM --------------------------------------------------------------- */

function ebmlSize(value) {
  for (let length = 1; length <= 8; length += 1) {
    if (value < 2 ** (7 * length) - 1) {
      const buffer = Buffer.alloc(length)
      let rest = value
      for (let index = length - 1; index >= 0; index -= 1) {
        buffer[index] = rest % 256
        rest = Math.floor(rest / 256)
      }
      buffer[0] |= 1 << (8 - length)
      return buffer
    }
  }
  throw new Error('ebml size too large')
}

function ebml(idHex, payload) {
  return Buffer.concat([Buffer.from(idHex, 'hex'), ebmlSize(payload.length), payload])
}

/** EBML header + Segment(Info, Tracks) — enough for duration and frame size. */
function makeWebm({ timecodeScale = 1000000, duration = 3000, width = 640, height = 360 } = {}) {
  const header = ebml(
    '1A45DFA3',
    Buffer.concat([ebml('4282', Buffer.from('webm', 'latin1')), ebml('4287', Buffer.from([1]))]),
  )
  const durationFloat = Buffer.alloc(4)
  durationFloat.writeFloatBE(duration)

  const info = ebml(
    '1549A966',
    Buffer.concat([ebml('2AD7B1', Buffer.from([0x0f, 0x42, 0x40])), ebml('4489', durationFloat)]),
  )
  const trackEntry = ebml(
    'AE',
    Buffer.concat([
      ebml('D7', Buffer.from([1])),
      ebml(
        'E0',
        Buffer.concat([ebml('B0', Buffer.from([0x02, 0x80])), ebml('BA', Buffer.from([0x01, 0x68]))]),
      ),
    ]),
  )
  const segment = ebml('18538067', Buffer.concat([info, ebml('1654AE6B', trackEntry)]))
  return Buffer.concat([header, segment])
}

/* ---- fixture set ------------------------------------------------------- */

const FIXTURE_FILES = {
  'report.pdf': () => makePdf({ pages: 3, title: '季度报告 Q3', author: 'Weave Test Suite' }),
  'bundle.zip': () =>
    makeZip([
      { name: 'docs/', dir: true },
      { name: 'docs/readme.txt', content: 'hello weave\n' },
      { name: 'data/values.csv', content: 'a,b\n1,2\n' },
      { name: 'image.bin', content: Buffer.from([1, 2, 3, 4, 5]) },
    ]),
  'broken.zip': () => Buffer.from('definitely not a zip file'),
  // A zip with no entries is legal: 22 bytes of end-of-central-directory.
  'empty.zip': () => makeZip([]),
  'archive.7z': () => Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]),
  'clip.mp4': () => makeMp4({}),
  'fake.mp4': () => Buffer.from('not really a video, just some text bytes'),
  'stream.webm': () => makeWebm({}),
  'movie.avi': () => Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('AVI ', 'latin1'), Buffer.alloc(64)]),
  'notes.xyz': () => Buffer.from('unknown container'),
}

function writeFixtures(directory) {
  fs.mkdirSync(directory, { recursive: true })
  for (const [name, build] of Object.entries(FIXTURE_FILES)) {
    fs.writeFileSync(path.join(directory, name), build())
  }
  return directory
}

/* ===========================================================================
 * Electron launcher (same shape as verify-thumbnails.mjs)
 * ========================================================================= */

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

/* ===========================================================================
 * Phase 1 — the backend module, in plain Node
 * ========================================================================= */

async function checkBackend(fixtureDir) {
  console.log('\n── 1/2  backend (preview-extra.cjs) ─────────────────')
  const previewExtra = require(path.join(weaveRoot, 'electron', 'preview-extra.cjs'))

  check(
    'preview-extra 暴露 pdfInfo / archiveList / videoInfo / openPath',
    ['pdfInfo', 'archiveList', 'videoInfo', 'openPath', 'classifyPreview'].every(
      (name) => typeof previewExtra[name] === 'function',
    ),
  )

  const pdfPath = path.join(fixtureDir, 'report.pdf')
  const pdf = await previewExtra.pdfInfo(pdfPath)
  check(
    'PDF：页数从页面对象数出来（3 页）',
    pdf.ok === true && pdf.pageCount === 3,
    `ok=${pdf.ok} pageCount=${pdf.pageCount}`,
  )
  check(
    'PDF：UTF-16BE 标题解码正确',
    pdf.ok === true && pdf.title === '季度报告 Q3',
    `title=${JSON.stringify(pdf.title)}`,
  )
  check(
    'PDF：字面量作者字符串解码正确',
    pdf.ok === true && pdf.author === 'Weave Test Suite',
    `author=${JSON.stringify(pdf.author)}`,
  )

  const pdfAgain = await previewExtra.pdfInfo(pdfPath)
  check(
    'PDF：第二次读取命中缓存（不重复解析）',
    pdf.cached === false && pdfAgain.cached === true && pdfAgain.pageCount === 3,
    `first.cached=${pdf.cached} second.cached=${pdfAgain.cached}`,
  )

  const wrongKind = await previewExtra.pdfInfo(path.join(fixtureDir, 'bundle.zip'))
  check(
    'PDF：非 PDF 扩展名返回 not-a-pdf',
    wrongKind.ok === false && wrongKind.reason === 'not-a-pdf',
    `reason=${wrongKind.reason}`,
  )

  const zipPath = path.join(fixtureDir, 'bundle.zip')
  const zip = await previewExtra.archiveList(zipPath)
  check(
    'ZIP：中央目录列出全部 4 个条目',
    zip.ok === true && zip.total === 4 && zip.entries?.length === 4,
    `ok=${zip.ok} total=${zip.total} listed=${zip.entries?.length}`,
  )
  const readme = zip.entries?.find((entry) => entry.name === 'docs/readme.txt')
  const dirEntry = zip.entries?.find((entry) => entry.name === 'docs/')
  check(
    'ZIP：文件名与解压后大小正确',
    readme?.size === 12 && readme?.dir === false && dirEntry?.dir === true,
    `readme.size=${readme?.size} dirFlag=${dirEntry?.dir}`,
  )
  check(
    'ZIP：汇总解压后总大小（12+8+5）',
    zip.totalSize === 25,
    `totalSize=${zip.totalSize}`,
  )

  const sevenZip = await previewExtra.archiveList(path.join(fixtureDir, 'archive.7z'))
  check(
    '7z：返回 unsupported 并说明需要插件',
    sevenZip.ok === false &&
      sevenZip.reason === 'unsupported' &&
      /插件/.test(sevenZip.error ?? ''),
    `reason=${sevenZip.reason} error=${sevenZip.error}`,
  )

  const brokenZip = await previewExtra.archiveList(path.join(fixtureDir, 'broken.zip'))
  check(
    '损坏的 zip：返回 not-a-zip（不抛异常）',
    brokenZip.ok === false && brokenZip.reason === 'not-a-zip',
    `reason=${brokenZip.reason}`,
  )

  const emptyZip = await previewExtra.archiveList(path.join(fixtureDir, 'empty.zip'))
  check(
    '空 zip：ok:true 且 0 个条目（不误判为损坏）',
    emptyZip.ok === true && emptyZip.total === 0 && emptyZip.entries?.length === 0,
    `ok=${emptyZip.ok} total=${emptyZip.total}`,
  )

  const mp4Path = path.join(fixtureDir, 'clip.mp4')
  const mp4 = await previewExtra.videoInfo(mp4Path)
  check(
    'MP4：moov/mvhd 读出时长 5000ms',
    mp4.ok === true && mp4.durationMs === 5000,
    `durationMs=${mp4.durationMs}`,
  )
  check(
    'MP4：tkhd 读出画面尺寸 1280×720',
    mp4.width === 1280 && mp4.height === 720,
    `${mp4.width}×${mp4.height}`,
  )

  const fakeMp4 = await previewExtra.videoInfo(path.join(fixtureDir, 'fake.mp4'))
  check(
    '假 MP4：返回 ok:false 而不是猜一个时长',
    fakeMp4.ok === false && /moov|索引/.test(fakeMp4.error ?? ''),
    `reason=${fakeMp4.reason} error=${fakeMp4.error}`,
  )

  const webm = await previewExtra.videoInfo(path.join(fixtureDir, 'stream.webm'))
  check(
    'WebM：EBML Info/Tracks 读出 3000ms 与 640×360',
    webm.ok === true && webm.durationMs === 3000 && webm.width === 640 && webm.height === 360,
    `durationMs=${webm.durationMs} ${webm.width}×${webm.height}`,
  )

  const avi = await previewExtra.videoInfo(path.join(fixtureDir, 'movie.avi'))
  check(
    'AVI：返回 unsupported 并说明容器限制',
    avi.ok === false && avi.reason === 'unsupported' && /插件/.test(avi.error ?? ''),
    `reason=${avi.reason}`,
  )

  check(
    '未知类型：classifyPreview 返回 unsupported',
    previewExtra.classifyPreview(path.join(fixtureDir, 'notes.xyz')).kind === 'unsupported',
  )

  const outsidePath = '\\\\server\\share\\preview.pdf'
  const outsideInfo = await previewExtra.pdfInfo(outsidePath)
  check(
    '越界路径：pdfInfo 走 allowlist 拒绝',
    outsideInfo.ok === false && outsideInfo.reason === 'not-allowed',
    `reason=${outsideInfo.reason}`,
  )

  process.env.WEAVE_PREVIEW_NO_OPEN = '1'
  const outsideOpen = await previewExtra.openPath(outsidePath)
  check(
    '越界路径：openPath 同样拒绝（不能借打开绕过 allowlist）',
    outsideOpen.ok === false && outsideOpen.reason === 'not-allowed',
    `reason=${outsideOpen.reason}`,
  )

  const allowedOpen = await previewExtra.openPath(mp4Path)
  check(
    '允许路径：openPath 校验通过（测试模式不真的启动播放器）',
    allowedOpen.ok === true && allowedOpen.opened === false,
    `ok=${allowedOpen.ok} opened=${allowedOpen.opened} message=${allowedOpen.message}`,
  )

  const stats = previewExtra.cacheStats()
  check(
    '缓存有内容且记录命中',
    stats.entries > 0 && stats.hits > 0,
    `entries=${stats.entries} hits=${stats.hits} misses=${stats.misses}`,
  )
}

/* ===========================================================================
 * Phase 2 — the running app
 * ========================================================================= */

async function checkApp(fixtureDir) {
  console.log('\n── 2/2  Electron + UI ───────────────────────────────')
  if (!fs.existsSync(electronExe)) throw new Error(`electron missing: ${electronExe}`)
  if (!fs.existsSync(distIndex)) {
    throw new Error('dist missing. Run: node node_modules/vite/bin/vite.js build')
  }

  const userData = userDataPath(outDir, '.previews-userdata')
  removeDirWithRetry(userData)
  fs.mkdirSync(userData, { recursive: true })

  const env = {
    ...process.env,
    WEAVE_SHOW: '1',
    WEAVE_USERDATA: userData,
    WEAVE_MCP: '0',
    // The suite must never launch a PDF reader / video player on this machine.
    WEAVE_PREVIEW_NO_OPEN: '1',
  }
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
    check('Electron 窗口加载构建产物', Boolean(page), page ? page.url().slice(-40) : 'no page')
    if (!page) throw new Error('main window not found')
    await page.waitForTimeout(800)

    /* ---- IPC surface ------------------------------------------------- */

    const bridge = await page.evaluate(() => {
      const preview = window.weave?.preview
      return {
        exists: Boolean(preview),
        methods: preview
          ? ['pdfInfo', 'archiveList', 'videoInfo', 'open'].filter(
              (name) => typeof preview[name] === 'function',
            )
          : [],
      }
    })
    check(
      'preload 暴露 preview 的 4 个方法',
      bridge.exists && bridge.methods.length === 4,
      `methods=${bridge.methods.join(',')}`,
    )

    const ipcPdf = await page.evaluate(
      (file) => window.weave.preview.pdfInfo(file),
      path.join(fixtureDir, 'report.pdf'),
    )
    check(
      'IPC：pdfInfo 返回页数与标题',
      ipcPdf.ok === true && ipcPdf.pageCount === 3 && ipcPdf.title === '季度报告 Q3',
      `pageCount=${ipcPdf.pageCount} title=${ipcPdf.title}`,
    )

    const ipcZip = await page.evaluate(
      (file) => window.weave.preview.archiveList(file),
      path.join(fixtureDir, 'bundle.zip'),
    )
    check(
      'IPC：archiveList 返回 4 个条目',
      ipcZip.ok === true && ipcZip.total === 4 && ipcZip.entries.length === 4,
      `total=${ipcZip.total}`,
    )

    const ipcVideo = await page.evaluate(
      (file) => window.weave.preview.videoInfo(file),
      path.join(fixtureDir, 'clip.mp4'),
    )
    check(
      'IPC：videoInfo 返回时长与画面尺寸',
      ipcVideo.ok === true && ipcVideo.durationMs === 5000 && ipcVideo.width === 1280,
      `durationMs=${ipcVideo.durationMs} ${ipcVideo.width}×${ipcVideo.height}`,
    )

    const ipcOutside = await page.evaluate(() =>
      window.weave.preview.open('\\\\server\\share\\preview.pdf'),
    )
    check(
      'IPC：open 对越界路径返回 not-allowed',
      ipcOutside.ok === false && ipcOutside.reason === 'not-allowed',
      `reason=${ipcOutside.reason}`,
    )

    const ipcOpen = await page.evaluate(
      (file) => window.weave.preview.open(file),
      path.join(fixtureDir, 'report.pdf'),
    )
    check(
      'IPC：open 对允许路径通过校验（测试模式不启动阅读器）',
      ipcOpen.ok === true && ipcOpen.opened === false,
      `ok=${ipcOpen.ok} opened=${ipcOpen.opened}`,
    )

    /* ---- UI: navigate to the fixture folder ------------------------- */

    const input = page.locator('input.location__input').first()
    await input.waitFor({ state: 'visible', timeout: 15000 })
    await input.click()
    await input.fill(fixtureDir)
    await input.press('Enter')

    const rowsReady = await until(
      async () => page.locator('.filerow__name').allTextContents(),
      (names) => names.includes('report.pdf'),
      15000,
    )
    check(
      '地址栏导航到夹具目录',
      normalizePath(await input.inputValue()) === normalizePath(fixtureDir) &&
        rowsReady.includes('report.pdf'),
      `${await input.inputValue()}`.slice(0, 60),
    )

    /** Hover one row and wait until its preview card settles. */
    const hoverCard = async (fileName, testId, settled) => {
      // 先把指针移开：指针已停在目标行上时，hover() 移到同一点不会产生新的
  // mouseenter，卡片就永远不弹（和浏览器原型 F10 同一个坑）。
  // 等够卡片的 220ms 关闭宽限期：否则上一张卡还没消失，读到的可能是它的状态。
  await page.mouse.move(10, 500)
  await page.waitForTimeout(400)
  await page.locator('.filerow', { hasText: fileName }).first().hover()
      const state = await until(
        async () =>
          page
            .locator(`.hovercard [data-testid="${testId}"]`)
            .last()
            .getAttribute('data-preview-state')
            .catch(() => null),
        (value) => value === settled,
        15000,
      )
      return state
    }

    /* ---- UI: PDF ----------------------------------------------------- */

    const pdfState = await hoverCard('report.pdf', 'preview-pdf', 'ready')
    const pdfCard = await page.evaluate(() => {
      const card = document.querySelector('.hovercard [data-testid="preview-pdf"]')
      const text = (testId) =>
        card?.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim() ?? null
      return {
        state: card?.getAttribute('data-preview-state') ?? null,
        pageCount: text('pdf-pagecount'),
        title: text('pdf-title'),
        openButton: Boolean(card?.querySelector('[data-testid="preview-pdf-open"]')),
        loadsMedia: card ? card.querySelectorAll('video, iframe, embed, object').length : -1,
      }
    })
    check('UI：PDF 卡片显示页数', pdfState === 'ready' && /3/.test(pdfCard.pageCount ?? ''), `pageCount=${pdfCard.pageCount}`)
    check('UI：PDF 卡片显示文档标题', pdfCard.title === '季度报告 Q3', `title=${pdfCard.title}`)
    check(
      'UI：PDF 卡片有“在系统应用中打开”按钮',
      pdfCard.openButton === true,
      `button=${pdfCard.openButton}`,
    )

    /* ---- UI: ZIP ----------------------------------------------------- */

    const zipState = await hoverCard('bundle.zip', 'preview-archive', 'ready')
    const zipCard = await page.evaluate(() => {
      const card = document.querySelector('.hovercard [data-testid="preview-archive"]')
      const rows = [...(card?.querySelectorAll('[data-testid="archive-entry"]') ?? [])]
      return {
        state: card?.getAttribute('data-preview-state') ?? null,
        rows: rows.length,
        names: rows.map((row) => row.querySelector('td')?.textContent?.trim() ?? ''),
        dirRows: rows.filter((row) => row.getAttribute('data-entry-dir') === 'true').length,
        total: card?.querySelector('[data-testid="archive-total"]')?.textContent?.trim() ?? null,
        totalSize: card?.querySelector('[data-testid="archive-total-size"]')?.textContent?.trim() ?? null,
      }
    })
    check(
      'UI：ZIP 卡片列出条目表格',
      zipState === 'ready' && zipCard.rows === 4 && zipCard.names.includes('docs/readme.txt'),
      `rows=${zipCard.rows} names=${zipCard.names.slice(0, 3).join(' | ')}`,
    )
    check(
      'UI：ZIP 卡片区分目录条目',
      zipCard.dirRows === 1,
      `dirRows=${zipCard.dirRows}`,
    )
    check(
      'UI：ZIP 卡片显示总数与解压后总大小',
      /4/.test(zipCard.total ?? '') && /25\s*B/.test(zipCard.totalSize ?? ''),
      `total=${zipCard.total} totalSize=${zipCard.totalSize}`,
    )

    /* ---- UI: video --------------------------------------------------- */

    const mp4State = await hoverCard('clip.mp4', 'preview-video', 'ready')
    const mp4Card = await page.evaluate(() => {
      const card = document.querySelector('.hovercard [data-testid="preview-video"]')
      const text = (testId) =>
        card?.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim() ?? null
      return {
        state: card?.getAttribute('data-preview-state') ?? null,
        duration: text('video-duration'),
        dimensions: text('video-dimensions'),
      }
    })
    check(
      'UI：视频卡片显示时长（00:05）',
      mp4State === 'ready' && mp4Card.duration === '00:05',
      `duration=${mp4Card.duration}`,
    )
    check(
      'UI：视频卡片显示画面尺寸（1280 × 720）',
      mp4Card.dimensions === '1280 × 720',
      `dimensions=${mp4Card.dimensions}`,
    )

    /* ---- UI: degraded states ---------------------------------------- */

    const fakeState = await hoverCard('fake.mp4', 'preview-video', 'degraded')
    const fakeCard = await page.evaluate(() => {
      const card = document.querySelector('.hovercard [data-testid="preview-video"]')
      return {
        state: card?.getAttribute('data-preview-state') ?? null,
        reason: card?.querySelector('[data-testid="preview-video-reason"]')?.textContent?.trim() ?? '',
        openButton: Boolean(card?.querySelector('[data-testid="preview-video-open"]')),
      }
    })
    check(
      'UI：假 MP4 降级为“读不到”，仍保留打开按钮',
      fakeState === 'degraded' && /moov|索引/.test(fakeCard.reason) && fakeCard.openButton,
      `reason=${fakeCard.reason.slice(0, 40)}`,
    )

    const sevenState = await hoverCard('archive.7z', 'preview-archive', 'degraded')
    const sevenCard = await page.evaluate(() => {
      const card = document.querySelector('.hovercard [data-testid="preview-archive"]')
      return {
        state: card?.getAttribute('data-preview-state') ?? null,
        reason: card?.querySelector('[data-testid="preview-archive-reason"]')?.textContent?.trim() ?? '',
      }
    })
    check(
      'UI：7z 降级并说明需要插件',
      sevenState === 'degraded' && /插件/.test(sevenCard.reason),
      `reason=${sevenCard.reason.slice(0, 40)}`,
    )

    /* ---- security red line ------------------------------------------ */

    const safety = await page.evaluate(() => {
      const card = document.querySelector('.hovercard')
      const html = card ? card.innerHTML : ''
      return {
        mediaElements: card ? card.querySelectorAll('video, iframe, embed, object, audio').length : -1,
        hasFileUrl: /file:\/\//i.test(html),
        srcAttributes: card
          ? [...card.querySelectorAll('[src]')].map((element) => element.getAttribute('src') ?? '')
          : [],
        localPathInSrc: card
          ? [...card.querySelectorAll('[src]')].some((element) => /^[a-zA-Z]:\\/.test(element.getAttribute('src') ?? ''))
          : true,
      }
    })
    check(
      '安全：预览卡片不创建 video/iframe/embed/object',
      safety.mediaElements === 0,
      `media elements=${safety.mediaElements}`,
    )
    check(
      '安全：预览卡片里没有 file:// 或本地路径出现在 src 上',
      safety.hasFileUrl === false && safety.localPathInSrc === false,
      `file://=${safety.hasFileUrl} src=${JSON.stringify(safety.srcAttributes)}`,
    )

    await hoverCard('report.pdf', 'preview-pdf', 'ready')
    await page.screenshot({ path: path.join(outDir, '33-preview-pdf.png') })
    await hoverCard('bundle.zip', 'preview-archive', 'ready')
    await page.screenshot({ path: path.join(outDir, '34-preview-archive.png') })
    await hoverCard('clip.mp4', 'preview-video', 'ready')
    await page.screenshot({ path: path.join(outDir, '35-preview-video.png') })
    await hoverCard('fake.mp4', 'preview-video', 'degraded')
    await page.screenshot({ path: path.join(outDir, '36-preview-degraded.png') })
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
}

/* ===========================================================================
 * main
 * ========================================================================= */

async function main() {
  // Both directories live under shots/, which is build output and already
  // ignored, so a leftover can never become an untracked file. They are kept
  // separate on purpose: the Electron phase wipes its userData directory, and
  // the fixtures must survive that.
  const fixtureDir = path.join(outDir, '.previews-fixtures')
  removeDirWithRetry(fixtureDir)
  writeFixtures(fixtureDir)

  await checkBackend(fixtureDir)
  await checkApp(fixtureDir)

  const passed = results.filter((result) => result.ok).length
  console.log(`\n${passed}/${results.length} preview checks passed`)
  fs.writeFileSync(
    path.join(outDir, 'preview-report.json'),
    JSON.stringify({ results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('preview verification FAILED: ' + (error?.message ?? error))
  process.exit(1)
})
