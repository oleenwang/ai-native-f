#!/usr/bin/env node
// Build a portable Windows distribution.
//
// There is no network here, so electron-builder / electron-packager cannot run.
// This assembles the same layout they produce by hand:
//
//   release/weave-<version>-win-x64/
//     Weave.exe                 (the Electron binary, renamed)
//     *.dll, locales/, ...
//     resources/app/            (our code, loaded as the app)
//
// A portable folder is honest about what it is: it runs where you unzip it, with
// no installer and no registry writes. Auto-update is NOT included — pretending
// otherwise would be worse than saying so.
//
// Also writes a store-only .zip (no external zip tool required).

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const repoRoot = path.resolve(weaveRoot, '..')

const pkg = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'package.json'), 'utf8'))
const version = pkg.version ?? '0.0.0'
const outRoot = path.join(repoRoot, 'release')
const appDir = path.join(outRoot, `weave-${version}-win-x64`)

function log(message) {
  console.log(`  ${message}`)
}

function copyTree(from, to, skip = () => false) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (skip(source, entry.name)) continue
    if (entry.isDirectory()) copyTree(source, target, skip)
    else fs.copyFileSync(source, target)
  }
}

/* --------------------------------------------------------------------------
 * 1. Electron runtime
 * ------------------------------------------------------------------------ */

const electronDist = path.join(weaveRoot, 'node_modules', 'electron', 'dist')
if (!fs.existsSync(electronDist)) {
  console.error(`electron dist missing: ${electronDist}`)
  process.exit(1)
}

fs.rmSync(appDir, { recursive: true, force: true })
fs.mkdirSync(appDir, { recursive: true })

// The default_app.asar would launch Electron's own starter app; removing it means
// our resources/app is the only candidate.
copyTree(electronDist, appDir, (_source, name) => name === 'resources')

const electronExe = path.join(appDir, 'electron.exe')
if (fs.existsSync(electronExe)) fs.renameSync(electronExe, path.join(appDir, 'Weave.exe'))

/* --------------------------------------------------------------------------
 * 2. Application payload
 * ------------------------------------------------------------------------ */

const resourcesApp = path.join(appDir, 'resources', 'app')
fs.mkdirSync(resourcesApp, { recursive: true })

copyTree(path.join(weaveRoot, 'dist'), path.join(resourcesApp, 'dist'))
copyTree(path.join(weaveRoot, 'electron'), path.join(resourcesApp, 'electron'))
copyTree(path.join(weaveRoot, 'examples'), path.join(resourcesApp, 'examples'))
fs.copyFileSync(path.join(weaveRoot, 'weave-mcp.cjs'), path.join(resourcesApp, 'weave-mcp.cjs'))

// The app manifest must point at our entry point and must not carry dev scripts.
const appManifest = {
  name: 'weave',
  productName: 'Weave',
  version,
  description: pkg.description ?? 'AI-native file manager with an embedded browser',
  main: 'electron/main.cjs',
  private: true,
}
fs.writeFileSync(path.join(resourcesApp, 'package.json'), JSON.stringify(appManifest, null, 2) + '\n', 'utf8')

// A README next to the executable so the folder explains itself.
fs.writeFileSync(
  path.join(appDir, 'README.txt'),
  [
    `Weave ${version} — 便携版`,
    '',
    '双击 Weave.exe 直接运行，不需要安装。',
    '',
    '把 Weave 接到任意 MCP 客户端（Claude Desktop / Qoder / WorkBuddy / Cursor / DSH）：',
    '',
    '  {',
    '    "mcpServers": {',
    '      "weave": {',
    '        "command": "node",',
    `        "args": ["${path.join(resourcesApp, 'weave-mcp.cjs').replace(/\\/g, '/')}"]`,
    '      }',
    '    }',
    '  }',
    '',
    '用户数据（插件、规则、抓取产物、审计日志）在：',
    '  %APPDATA%\\Weave',
    '  %USERPROFILE%\\Documents\\Weave',
    '',
    '本版本不含自动更新。',
  ].join('\n'),
  'utf8',
)

/* --------------------------------------------------------------------------
 * 3. Zip (store-only, no external tool)
 * ------------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function collectFiles(dir, base = '') {
  const files = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...collectFiles(full, rel))
    else files.push({ rel, full })
  }
  return files
}

function writeZip(sourceDir, zipPath) {
  const files = collectFiles(sourceDir)
  const chunks = []
  const central = []
  let offset = 0

  for (const file of files) {
    const data = fs.readFileSync(file.full)
    const name = Buffer.from(file.rel, 'utf8')
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt16LE(0, 10) // time
    local.writeUInt16LE(0x21, 12) // date (1980-01-01)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)

    chunks.push(local, name, data)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt16LE(0, 10)
    entry.writeUInt16LE(0, 12)
    entry.writeUInt16LE(0x21, 14)
    entry.writeUInt32LE(crc, 16)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(data.length, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, name)

    offset += local.length + name.length + data.length
  }

  const centralBuffer = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)

  fs.writeFileSync(zipPath, Buffer.concat([...chunks, centralBuffer, end]))
  return { files: files.length, bytes: fs.statSync(zipPath).size }
}

/* --------------------------------------------------------------------------
 * 4. Report
 * ------------------------------------------------------------------------ */

const zipPath = path.join(outRoot, `weave-${version}-win-x64.zip`)
const zipInfo = writeZip(appDir, zipPath)

const totalBytes = (() => {
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
      const full = path.join(dir, entry.name)
      return sum + (entry.isDirectory() ? walk(full) : fs.statSync(full).size)
    }, 0)
  return walk(appDir)
})()

console.log('')
log(`version    ${version}`)
log(`folder     ${appDir}`)
log(`size       ${(totalBytes / 1024 / 1024).toFixed(1)} MB`)
log(`zip        ${zipPath}`)
log(`zip size   ${(zipInfo.bytes / 1024 / 1024).toFixed(1)} MB (${zipInfo.files} files)`)
log(`entry      resources/app/electron/main.cjs`)
log('note       portable; no installer, no auto-update')
