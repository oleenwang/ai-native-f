// Download a portable Git for Windows (MinGit) into <workspace>/.tools.
//
// This machine has no git, and the project needs version control before any
// parallel work. MinGit is a self-contained zip (~50 MB) with no installer.

import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'

const WORKSPACE = process.env.WEAVE_WORKSPACE ?? process.cwd()
const TOOLS = path.join(WORKSPACE, '.tools')
const DEST = path.join(TOOLS, 'mingit')

async function getJson(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': 'weave-git-bootstrap', accept: 'application/vnd.github+json' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
  return response.json()
}

/**
 * Stream a URL to a file, following redirects manually.
 *
 * GitHub release assets redirect to objects.githubusercontent.com, and
 * Node's fetch fails that hop in this environment; node:https with explicit
 * redirect handling works.
 */
function download(url, target, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('too many redirects'))
    const request = https.get(
      url,
      { headers: { 'user-agent': 'weave-git-bootstrap', accept: 'application/octet-stream' }, timeout: 60000 },
      (response) => {
        const { statusCode, headers } = response
        if (statusCode && statusCode >= 300 && statusCode < 400 && headers.location) {
          response.destroy()
          const next = new URL(headers.location, url).toString()
          return resolve(download(next, target, redirects + 1))
        }
        if (statusCode !== 200) {
          response.destroy()
          return reject(new Error(`HTTP ${statusCode} for ${url}`))
        }

        const total = Number(headers['content-length'] ?? 0)
        let received = 0
        const file = fs.createWriteStream(target)
        response.on('data', (chunk) => {
          received += chunk.length
          if (total) {
            const pct = Math.round((received / total) * 100)
            process.stdout.write(`\r  downloading ${pct}% (${(received / 1e6).toFixed(1)} MB)`)
          }
        })
        response.pipe(file)
        file.on('finish', () => {
          file.close()
          process.stdout.write('\n')
          resolve(target)
        })
        file.on('error', reject)
        response.on('error', reject)
      },
    )
    request.on('error', reject)
    request.on('timeout', () => {
      request.destroy()
      reject(new Error('download timed out'))
    })
  })
}

async function main() {
  if (fs.existsSync(path.join(DEST, 'cmd', 'git.exe'))) {
    console.log(`git already present at ${DEST}`)
    return
  }

  console.log('looking up the latest Git for Windows release…')
  const release = await getJson('https://api.github.com/repos/git-for-windows/git/releases/latest')
  console.log(`  release: ${release.tag_name}`)

  const asset = (release.assets ?? []).find((a) => /^MinGit-.*-64-bit\.zip$/i.test(a.name))
  if (!asset) {
    const names = (release.assets ?? []).map((a) => a.name).join(', ')
    throw new Error(`no MinGit 64-bit zip in this release. assets: ${names.slice(0, 400)}`)
  }
  console.log(`  asset: ${asset.name} (${(asset.size / 1e6).toFixed(1)} MB)`)

  // GitHub's release CDN is unreachable from this network, but the npmmirror
  // binary mirror carries the same artifact. Try GitHub first, then the mirror.
  const tag = release.tag_name
  const candidates = [
    asset.browser_download_url,
    `https://registry.npmmirror.com/-/binary/git-for-windows/${tag}/${asset.name}`,
  ]

  const zipPath = path.join(TOOLS, asset.name)
  fs.mkdirSync(TOOLS, { recursive: true })

  let downloaded = false
  for (const url of candidates) {
    try {
      console.log(`  trying ${new URL(url).host}…`)
      await download(url, zipPath)
      downloaded = true
      break
    } catch (error) {
      console.log(`    failed: ${error.message}`)
    }
  }
  if (!downloaded) throw new Error('could not download MinGit from any source')

  // Extract with PowerShell: Node has no built-in zip reader.
  const { spawnSync } = await import('node:child_process')
  fs.mkdirSync(DEST, { recursive: true })
  const extract = spawnSync(
    'powershell',
    ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${DEST}' -Force`],
    { stdio: 'inherit' },
  )
  if (extract.status !== 0) throw new Error('Expand-Archive failed')
  fs.rmSync(zipPath, { force: true })

  const gitExe = path.join(DEST, 'cmd', 'git.exe')
  if (!fs.existsSync(gitExe)) throw new Error(`git.exe not found after extraction at ${gitExe}`)
  console.log(`\ninstalled: ${gitExe}`)
}

main().catch((error) => {
  console.error('FAILED: ' + error.message)
  process.exit(1)
})
