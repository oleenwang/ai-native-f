// Minimal .env loader (no dependencies).
//
// 查找顺序（先找到先用，后面的不覆盖前面）：
//   1. <repo-root>/.env          项目自己的
//   2. <repo-root>/../.env       上一层目录，统一存放密钥的位置
//
// 为什么要有第二条：密钥集中放在一个地方（比如 D:\work\.env）比散落在每个项目
// 里更好管 —— 换机器只搬一个文件，也不会因为某个项目目录被清理而丢。项目根的
// .env 仍然优先，方便单个项目临时覆盖。
//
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

/** 密钥文件候选路径，按优先级从高到低。 */
export const ENV_CANDIDATES = [
  path.join(REPO_ROOT, '.env'),
  path.resolve(REPO_ROOT, '..', '.env'),
]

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
 *
 * 不给 filePath 时按 ENV_CANDIDATES 逐个找，第一个存在的就够用；项目根的
 * 存在时也仍然读上层，让两边可以互补（比如 token 在 D:\work\.env，而某个
 * 项目级开关在自己目录的 .env 里）。
 *
 * @returns {{ loaded: string[], file: string, found: boolean, files: string[] }}
 */
export function loadEnv(filePath) {
  const targets = filePath ? [filePath] : ENV_CANDIDATES
  const loaded = []
  const used = []
  for (const target of targets) {
    if (!fs.existsSync(target)) continue
    used.push(target)
    const values = parseEnvFile(target)
    for (const [key, value] of Object.entries(values)) {
      if (process.env[key] === undefined) {
        process.env[key] = value
        loaded.push(key)
      }
    }
  }
  return {
    loaded,
    file: used[0] ?? targets[0],
    files: used,
    found: used.length > 0,
  }
}

/** Require a variable, with an error that says exactly what to do. */
export function requireEnv(key, hint) {
  const value = process.env[key]
  if (!value) {
    console.error(`缺少 ${key}。`)
    console.error(
      hint ??
        `把它填进 ${ENV_CANDIDATES.join(' 或 ')}，或临时设成环境变量。`,
    )
    process.exit(1)
  }
  return value
}
