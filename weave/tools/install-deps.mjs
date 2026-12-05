// Weave dependency installer.
//
// Why this exists: this machine has no npm CLI and pnpm's Windows bootstrap
// symlink fails (EPERM), so `npm install` / `pnpm add` cannot run. We therefore
// resolve packages straight from the npm registry and unpack the tarballs.
//
// Usage:
//   node tools/install-deps.mjs                # install everything in deps.json
//   node tools/install-deps.mjs react vite     # install only named packages
//
// Zero runtime dependencies: registry access uses node:https, extraction uses
// the system `tar` (bsdtar ships with Windows 10+).

import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractTarball } from './tar.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const registry = process.env.WEAVE_REGISTRY ?? 'https://registry.npmjs.org'

function get(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { 'user-agent': 'weave-installer', accept: '*/*' }, timeout: 60000 },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.destroy()
          if (redirects > 5) return reject(new Error('too many redirects: ' + url))
          return resolve(get(res.headers.location, redirects + 1))
        }
        if (res.statusCode !== 200) {
          res.destroy()
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`))
        }
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks)))
      },
    )
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('timeout ' + url))
    })
  })
}

async function fetchMeta(name) {
  const buf = await get(`${registry}/${name}`)
  return JSON.parse(buf.toString('utf8'))
}

function pickVersion(meta, spec) {
  // spec may be "1.2.3", "^1.2.3", "latest", or a dist-tag
  const tag = spec.startsWith('^') || spec.startsWith('~') ? spec.replace(/^[\^~]/, '') : spec
  if (tag === 'latest') return meta['dist-tags'].latest
  if (meta.versions?.[tag]) return tag
  // range-ish: take the highest published version that satisfies the major
  const wantMajor = /^\d+/.test(tag) ? Number(tag.split('.')[0]) : null
  const versions = Object.keys(meta.versions ?? {})
  const candidates = versions
    .filter((v) => !v.includes('-'))
    .filter((v) => (wantMajor === null ? true : Number(v.split('.')[0]) === wantMajor))
    .sort((a, b) => {
      const pa = a.split('.').map(Number)
      const pb = b.split('.').map(Number)
      for (let i = 0; i < 3; i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
      }
      return 0
    })
  if (!candidates.length) throw new Error(`no version of ${name} satisfies ${spec}`)
  return candidates[candidates.length - 1]
}

async function installOne(name, spec, target, seen) {
  if (seen.has(name)) return null
  seen.add(name)

  const dest = path.join(target, 'node_modules', name)
  if (fs.existsSync(path.join(dest, 'package.json'))) {
    const existing = JSON.parse(fs.readFileSync(path.join(dest, 'package.json'), 'utf8'))
    console.log(`  = ${name}@${existing.version} (already present)`)
    // Already on disk, but its own dependencies may still be missing.
    await installDepsOf(existing, target, seen)
    return existing.version
  }

  const meta = await fetchMeta(name)
  const version = pickVersion(meta, spec)
  const info = meta.versions?.[version]
  if (!info) throw new Error(`${name}@${version} not found in registry metadata`)

  const tgz = await get(info.dist.tarball)
  fs.mkdirSync(dest, { recursive: true })
  const tmp = path.join(target, '.cache', `${name.replace(/[\/@]/g, '-')}-${version}.tgz`)
  fs.mkdirSync(path.dirname(tmp), { recursive: true })
  fs.writeFileSync(tmp, tgz)

  const { files } = extractTarball(tgz, dest, 1)

  const pkg = JSON.parse(fs.readFileSync(path.join(dest, 'package.json'), 'utf8'))
  console.log(`  + ${name}@${pkg.version} (${tgz.length} bytes, ${files} files)`)

  await installDepsOf(pkg, target, seen)

  return pkg.version
}

/** Install the runtime dependencies declared by a package manifest. */
async function installDepsOf(pkg, target, seen) {
  // optionalDependencies matter here: esbuild and rollup ship their native
  // binaries as platform-specific optional deps, and Vite will not run
  // without them.
  const deps = { ...(pkg.dependencies ?? {}) }
  const optional = pkg.optionalDependencies ?? {}

  for (const [depName, depSpec] of Object.entries(deps)) {
    if (seen.has(depName)) continue
    try {
      await installOne(depName, depSpec, target, seen)
    } catch (err) {
      console.error(`  ! ${pkg.name} -> ${depName} failed: ${err.message}`)
    }
  }

  for (const [depName, depSpec] of Object.entries(optional)) {
    if (seen.has(depName)) continue
    try {
      await installOne(depName, depSpec, target, seen)
    } catch (err) {
      // Optional deps are allowed to fail (wrong platform, etc.).
      console.log(`  - ${pkg.name} -> ${depName} skipped (${err.message})`)
    }
  }
}

async function main() {
  const target = root
  const requested = process.argv.slice(2)

  let specs = {}
  const depsFile = path.join(root, 'deps.json')
  if (fs.existsSync(depsFile)) {
    specs = JSON.parse(fs.readFileSync(depsFile, 'utf8'))
  } else {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    specs = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  }

  const names = requested.length ? requested : Object.keys(specs)
  fs.mkdirSync(path.join(target, 'node_modules'), { recursive: true })
  const seen = new Set()

  console.log(`installing ${names.length} package(s) into ${target}`)
  const failures = []
  for (const name of names) {
    const spec = specs[name] ?? 'latest'
    try {
      await installOne(name, spec, target, seen)
    } catch (err) {
      failures.push(`${name}: ${err.message}`)
      console.error(`  ! ${name} failed: ${err.message}`)
    }
  }

  if (failures.length) {
    console.error('\nfailures:\n  ' + failures.join('\n  '))
    process.exit(1)
  }
  console.log('done')
}

main().catch((e) => {
  console.error('FATAL ' + e.message)
  process.exit(1)
})
