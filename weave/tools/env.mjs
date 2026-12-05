// Minimal .env loader (no dependencies).
//
// Reads <repo-root>/.env and copies its KEY=VALUE pairs into process.env.
// Existing environment variables win, so a one-off `$env:GITHUB_TOKEN = "..."`
// still overrides the file.
//
// Supported syntax:
//   KEY=value
//   KEY="value with spaces"
//   KEY='single quoted'
//   # comment
//   export KEY=value        (the `export` prefix is ignored)
//
// Values are NOT expanded or interpolated — keep it predictable.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/** Repository root: weave/tools -> weave -> repo root. */
export const REPO_ROOT = path.resolve(here, '..', '..')

/** Parse a .env file into a plain object. Returns {} when the file is absent. */
export function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {}
  const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  const out = {}

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    const withoutExport = line.replace(/^export\s+/, '')
    const eq = withoutExport.indexOf('=')
    if (eq <= 0) continue

    const key = withoutExport.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue

    let value = withoutExport.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    } else {
      // Strip an unquoted trailing comment: KEY=value  # note
      const hash = value.search(/\s#/)
      if (hash >= 0) value = value.slice(0, hash).trim()
    }

    out[key] = value
  }
  return out
}

/**
 * Load .env into process.env without overwriting anything already set.
 * @returns {{ loaded: string[], file: string, found: boolean }}
 */
export function loadEnv(filePath = path.join(REPO_ROOT, '.env')) {
  const values = parseEnvFile(filePath)
  const loaded = []
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined) {
      process.env[key] = value
      loaded.push(key)
    }
  }
  return { loaded, file: filePath, found: fs.existsSync(filePath) }
}

/** Require a variable, with an error that says exactly what to do. */
export function requireEnv(key, hint) {
  const value = process.env[key]
  if (!value) {
    console.error(`缺少 ${key}。`)
    console.error(hint ?? `把它填进 ${path.join(REPO_ROOT, '.env')}，或临时设成环境变量。`)
    process.exit(1)
  }
  return value
}
