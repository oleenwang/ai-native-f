// P0.4 probe: set a cookie in one app launch, read it back in a second launch
// with the same userData directory.
//
// A pass means the persistent partition keeps session state across restarts,
// which is what lets Weave reuse a Cloudflare clearance cookie across runs.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(here, '..', '..')
const electronExe = path.join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
const userData = path.join(here, '.userdata')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

/** Launch Electron for one phase and resolve with the SPIKE_* marker it prints. */
function runPhase(phase) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, WEAVE_SPIKE_PHASE: phase, WEAVE_SPIKE_USERDATA: userData }
    // This DSH session exports ELECTRON_RUN_AS_NODE=1; left in place, electron
    // behaves as plain Node and fails to load the runtime module.
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_NO_ATTACH_CONSOLE

    const child = spawn(electronExe, [path.join(here, 'main.cjs')], {
      cwd: here,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let out = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      out += chunk
      const match = /SPIKE_(SET|READ) (\{.*\})/.exec(out)
      if (match) finish(JSON.parse(match[2]))
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => {
      const text = d.toString()
      if (/Error|error/i.test(text)) process.stderr.write(`  [${phase}] ${text}`)
    })

    child.on('exit', () => finish(out ? null : null))
    setTimeout(() => {
      child.kill()
      finish(null)
    }, 45000)
  })
}

async function main() {
  if (!fs.existsSync(electronExe)) {
    throw new Error(`electron not installed at ${electronExe}`)
  }

  // Start from a clean profile so the result is not a leftover from a prior run.
  fs.rmSync(userData, { recursive: true, force: true })
  fs.mkdirSync(userData, { recursive: true })

  console.log('launch 1: set phase')
  const set = await runPhase('set')
  if (!set) throw new Error('set phase produced no marker')
  check('cookie written in first launch', set.count >= 1 && set.names.includes('weave_probe'), JSON.stringify(set))

  console.log('\nlaunch 2: read phase (fresh process, same userData)')
  const read = await runPhase('read')
  if (!read) throw new Error('read phase produced no marker')
  check(
    'partition persisted across restart',
    read.probeValue === 'persisted_ok',
    `probeValue=${read.probeValue} names=${read.names?.join(',')}`,
  )
  check(
    'webview guest shares the persistent partition',
    read.cookieCount >= 1,
    `cookieCount=${read.cookieCount}`,
  )
  check('userData directory is the one we set', path.resolve(read.userData) === path.resolve(userData), read.userData)

  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} session checks passed`)
  fs.writeFileSync(
    path.join(here, 'spike-report.json'),
    JSON.stringify({ set, read, results, at: new Date().toISOString() }, null, 2),
  )
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((error) => {
  console.error('SPIKE FAILED: ' + error.message)
  process.exit(1)
})
