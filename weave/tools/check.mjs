// One-command verification baseline.
//
//   node tools/check.mjs
//
// Builds the prototype, serves it on an ephemeral port, runs the end-to-end
// suite against it, then tears everything down. Exits non-zero on any failure
// so CI can gate on it.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { startServer, projectRoot } from './static-server.mjs'

const NODE = process.execPath
const VITE = path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js')

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options })
    child.on('exit', (code) => resolve(code ?? 1))
    child.on('error', (error) => {
      console.error(`failed to start ${command}: ${error.message}`)
      resolve(1)
    })
  })
}

async function main() {
  console.log('── 1/3  build ──────────────────────────────────')
  if (!fs.existsSync(VITE)) {
    console.error('vite is not installed. Run: node tools/install-deps.mjs')
    process.exit(1)
  }
  const buildCode = await run(NODE, [VITE, 'build'], { cwd: projectRoot })
  if (buildCode !== 0) {
    console.error('build failed')
    process.exit(buildCode)
  }

  console.log('\n── 2/3  serve ──────────────────────────────────')
  const server = await startServer({ port: 0 })
  console.log(`serving ${server.url}`)

  console.log('\n── 3/3  verify ─────────────────────────────────')
  const verifyCode = await run(NODE, [path.join(projectRoot, 'tools', 'verify.mjs')], {
    cwd: projectRoot,
    env: { ...process.env, WEAVE_URL: server.url },
  })

  await server.close()

  if (verifyCode === 0) {
    console.log('\n✔ all checks passed')
  } else {
    console.error('\n✘ verification failed')
  }
  process.exit(verifyCode)
}

main().catch((error) => {
  console.error('check failed: ' + error.message)
  process.exit(1)
})
