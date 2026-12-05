// Install the Electron binary without running electron's postinstall.
//
// The electron npm package downloads its binary from GitHub releases in a
// postinstall script, and that CDN is unreachable here. This fetches the same
// binary from the npmmirror mirror instead and lays it out the way electron's
// index.js expects:
//
//   node_modules/electron/dist/electron.exe
//   node_modules/electron/path.txt   -> "electron.exe"
//
// Run install-deps.mjs first so the npm package itself is present.

import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(here, '..')
const electronDir = path.join(projectRoot, 'node_modules', 'electron')

function request(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('too many redirects'))
    const req = https.get(
      url,
      { headers: { 'user-agent': 'weave-electron-bootstrap' }, timeout: 60000 },
      (res) => {
        const { statusCode, headers } = res
        if (statusCode >= 300 && statusCode < 400 && headers.location) {
          res.destroy()
          return resolve(request(new URL(headers.location, url).toString(), redirects + 1))
        }
        if (statusCode !== 200) {
          res.destroy()
          return reject(new Error(`HTTP ${statusCode} for ${url}`))
        }
        resolve(res)
      },
    )
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('timeout ' + url))
    })
  })
}

async function download(url, target) {
  const res = await request(url)
  const total = Number(res.headers['content-length'] ?? 0)
  let received = 0
  await new Promise((resolve, reject) => {
    const file = fs.createWriteStream(target)
    res.on('data', (chunk) => {
      received += chunk.length
      if (total) {
        process.stdout.write(`\r  downloading ${Math.round((received / total) * 100)}% (${(received / 1e6).toFixed(1)} MB)`)
      }
    })
    res.pipe(file)
    file.on('finish', () => {
      file.close()
      process.stdout.write('\n')
      resolve()
    })
    file.on('error', reject)
    res.on('error', reject)
  })
}

async function main() {
  if (!fs.existsSync(path.join(electronDir, 'package.json'))) {
    throw new Error('electron package missing. Run: node tools/install-deps.mjs electron')
  }

  const version = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version
  const marker = path.join(electronDir, 'path.txt')
  const exe = path.join(electronDir, 'dist', 'electron.exe')

  if (fs.existsSync(exe)) {
    console.log(`electron binary already installed: ${version}`)
    return
  }

  console.log(`installing electron ${version} binary`)

  const url = `https://npmmirror.com/mirrors/electron/${version}/electron-v${version}-win32-x64.zip`
  const zip = path.join(electronDir, 'electron-bin.zip')
  console.log(`  source: ${url}`)
  await download(url, zip)

  const dist = path.join(electronDir, 'dist')
  fs.mkdirSync(dist, { recursive: true })
  const extracted = spawnSync(
    'powershell',
    ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dist}' -Force`],
    { stdio: 'inherit' },
  )
  if (extracted.status !== 0) throw new Error('Expand-Archive failed')
  fs.rmSync(zip, { force: true })

  if (!fs.existsSync(exe)) throw new Error(`electron.exe missing after extraction: ${exe}`)
  // No trailing newline: electron's index.js joins this verbatim into a path,
  // and a stray "\n" makes the existence check fail and trigger a re-download.
  fs.writeFileSync(marker, 'electron.exe')

  console.log(`\ninstalled: ${exe}`)
}

main().catch((error) => {
  console.error('FAILED: ' + error.message)
  process.exit(1)
})
