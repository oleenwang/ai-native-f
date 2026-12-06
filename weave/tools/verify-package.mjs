// P6.6 acceptance: the packaged app actually starts.
//
// Launched the same way the other verifiers launch Electron (child_process with
// pipes). `Start-Process` from PowerShell proved unreliable here — the process
// quits before `app.whenReady()` — which says nothing about the package.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeDirWithRetry } from './test-utils.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const repoRoot = path.resolve(weaveRoot, '..')

const pkg = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'package.json'), 'utf8'))
const version = pkg.version ?? '0.0.0'
const appDir = path.join(repoRoot, 'release', `weave-${version}-win-x64`)
const exe = path.join(appDir, 'Weave.exe')
const userData = path.join(here, '.package-userdata')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function exists(relative) {
  return fs.existsSync(path.join(appDir, relative))
}

async function main() {
  check('the distribution folder exists', fs.existsSync(appDir), appDir)
  if (!fs.existsSync(appDir)) process.exit(1)

  check('the executable is present', fs.existsSync(exe))
  check('the app payload is in resources/app', exists('resources/app/package.json'))
  check('the renderer bundle is included', exists('resources/app/dist/index.html'))
  check('the main process is included', exists('resources/app/electron/main.cjs'))
  check('the MCP forwarder is included', exists('resources/app/weave-mcp.cjs'))
  check('the example plugins are included', exists('resources/app/examples/plugins/csv-tools/plugin.json'))

  // Electron's own runtime files must be complete or the app cannot boot.
  const runtimeFiles = ['icudtl.dat', 'ffmpeg.dll', 'resources/app/electron/preload.cjs']
  const missingRuntime = runtimeFiles.filter((file) => !exists(file))
  check('the Electron runtime is complete', missingRuntime.length === 0, missingRuntime.join(',') || 'ok')

  removeDirWithRetry(userData)

  // Install one example plugin so plugin loading is actually exercised.
  const pluginsDir = path.join(userData, 'plugins')
  fs.mkdirSync(pluginsDir, { recursive: true })
  const examplePlugin = path.join(weaveRoot, 'examples', 'plugins', 'csv-tools')
  if (fs.existsSync(examplePlugin)) {
    fs.cpSync(examplePlugin, path.join(pluginsDir, 'csv-tools'), { recursive: true })
  }

  const env = { ...process.env, WEAVE_SHOW: '1', WEAVE_USERDATA: userData }
  delete env.ELECTRON_RUN_AS_NODE

  const startedAt = Date.now()
  const child = spawn(exe, [], { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] })

  let output = ''
  const ready = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 40000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('WEAVE_WINDOW_READY')) {
        clearTimeout(timer)
        resolve(true)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('exit', () => {
      clearTimeout(timer)
      resolve(false)
    })
  })

  const didStart = await ready
  const startupMs = Date.now() - startedAt

  check('the packaged app reaches window-ready', didStart, `${startupMs} ms`)

  // The MCP bridge starts after the renderer finishes loading, which is after
  // the window-ready log; give it a moment rather than racing it.
  if (didStart) {
    for (let attempt = 0; attempt < 20 && !output.includes('WEAVE_MCP_READY'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  check('it stays running after start', child.exitCode === null, `exitCode=${child.exitCode}`)
  check(
    'it creates its user data folder',
    fs.existsSync(userData),
    userData,
  )
  if (didStart) {
    check('the MCP bridge starts in the packaged app', output.includes('WEAVE_MCP_READY'))
    // 插件启动比 MCP 桥晚：发现阶段要读 manifest、校验 ui 声明、再起子进程。
    // 之前只等到 MCP_READY 就断言插件，属于在事件发生前检查它。
    for (let attempt = 0; attempt < 32 && !output.includes('WEAVE_PLUGINS_READY'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    check(
      'an installed plugin loads in the packaged app',
      /WEAVE_PLUGINS_READY[^\n]*"started":true/.test(output),
      (output.match(/WEAVE_PLUGINS_READY.*/) ?? [''])[0].slice(0, 120),
    )
  }

  try {
    child.kill()
  } catch {
    /* already gone */
  }
  await new Promise((resolve) => setTimeout(resolve, 1500))

  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} package checks passed`)
  if (passed !== results.length) {
    const tail = output.split('\n').slice(-12).join('\n')
    if (tail.trim()) console.error(`\napp output:\n${tail}`)
  }
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error(`P6.6 FAILED: ${error.message}`)
  process.exit(1)
})
