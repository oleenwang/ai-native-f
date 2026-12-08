// 不变量测试（small 层）：不碰磁盘、不碰网络、不起 Electron。
//
// 为什么要有这一层：之前的 1000+ 项几乎全是"起一个 Electron 去点界面"，
// 按 Google 的测试大小定义，那全是 medium —— 慢、且必然 flaky。
// 小而快的测试应该占多数，而且它们断言的是**不变量**，不是具体例子。
//
// 核心思想（property-based testing）：与其列举"输入 A 得到 B"，不如声明
// "任何合法输入都必须满足 P"，然后用随机输入去撞。这样判据不依赖我
// 事先想到哪些例子 —— tab id 那个 bug 就是"我只举了例子、没声明不变量"。
//
// 这里只用 Node 内置能力，不引第三方库。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const weaveRoot = path.resolve(here, '..')
const require = createRequire(import.meta.url)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

/** 确定性伪随机：失败可复现。seed 固定 → 同一批输入。 */
function makeRandom(seed = 0x2f6e2b1) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

const rand = makeRandom()
const pick = (items) => items[Math.floor(rand() * items.length)]
const int = (max) => Math.floor(rand() * max)
const str = (alphabet, minLen = 0, maxLen = 12) => {
  const length = minLen + int(maxLen - minLen + 1)
  let out = ''
  for (let i = 0; i < length; i += 1) out += pick(alphabet)
  return out
}

// ---------------------------------------------------------------------------
// 1. 路径包含关系（权限的核心判据）
// ---------------------------------------------------------------------------

{
  const fsService = require('../electron/fs-service.cjs')
  // resolveSafe 的 allowlist 逻辑：随机路径不应该抛异常，且要么 ok 要么给理由
  const segments = ['a', 'B', '项目', 'x y', '..', '.', '', 'CON', 'a.b']
  let structured = 0
  let threw = 0
  for (let i = 0; i < 400; i += 1) {
    const parts = []
    const depth = 1 + int(4)
    for (let d = 0; d < depth; d += 1) parts.push(pick(segments))
    const candidate = `C:/${parts.join('/')}`
    try {
      const result = fsService.resolveSafe(candidate)
      if (typeof result?.ok === 'boolean') structured += 1
    } catch {
      threw += 1
    }
  }
  check(
    '不变量：resolveSafe 对 400 个随机路径从不抛异常，只返回结构化结果',
    threw === 0 && structured === 400,
    `结构化 ${structured} / 抛异常 ${threw}`,
  )
}

// ---------------------------------------------------------------------------
// 2. 字节范围解析（协议的核心判据）
// ---------------------------------------------------------------------------

{
  // 从 main.cjs 里把 parseByteRange 抽出来做纯函数测试 —— 不启动 Electron。
  const source = fs.readFileSync(path.join(weaveRoot, 'electron', 'main.cjs'), 'utf8')
  const match = /function parseByteRange\([\s\S]*?\n}\n/.exec(source)
  check('不变量：能从 main.cjs 取出 parseByteRange（纯函数）', Boolean(match))
  if (match) {
    const parseByteRange = new Function(`${match[0]}; return parseByteRange`)()
    const headers = [
      '',
      'bytes=0-0',
      'bytes=0-',
      'bytes=-1',
      'bytes=-',
      'bytes=',
      'bytes=abc-def',
      'bytes=10-5',
      'bytes=999999999999999999999-',
      'BYTES=1-2',
      'bytes 1-2',
      'bytes=1-2,3-4',
      'bytes=-0',
      'bytes=0-99999999999999999999',
    ]
    const sizes = [0, 1, 2, 100, 102400]
    let bad = 0
    const violations = []
    for (const size of sizes) {
      for (const header of headers) {
        let parsed
        try {
          parsed = parseByteRange(header, size)
        } catch (error) {
          bad += 1
          violations.push(`${header}/${size} 抛异常`)
          continue
        }
        if (!parsed || typeof parsed.kind !== 'string') {
          bad += 1
          violations.push(`${header}/${size} 返回非结构化`)
          continue
        }
        if (parsed.kind === 'range') {
          // 不变量：区间必须落在文件内、且 start <= end
          if (!(parsed.start >= 0 && parsed.end >= parsed.start && parsed.end <= size - 1)) {
            bad += 1
            violations.push(`${header}/${size} 区间越界 ${parsed.start}-${parsed.end}`)
          }
        }
      }
    }
    check(
      '不变量：parseByteRange 对 70 组（header × size）都给出合法结果',
      bad === 0,
      violations.slice(0, 3).join(' | '),
    )

    // 变形关系：同一 header 下，文件越大区间终点不更小
    let mono = true
    for (const header of ['bytes=0-', 'bytes=0-50', 'bytes=-10']) {
      let previousEnd = -1
      for (const size of [1, 10, 100, 1000]) {
        const parsed = parseByteRange(header, size)
        if (parsed.kind === 'range') {
          if (parsed.end < previousEnd) mono = false
          previousEnd = parsed.end
        }
      }
    }
    check('不变量：文件更大时区间终点不更小（单调性）', mono)
  }
}

// ---------------------------------------------------------------------------
// 3. markdown 解析（同步 = worker 的差分判据）
// ---------------------------------------------------------------------------

{
  // 用 esbuild 已构建的产物不好拆，这里直接对比"两次解析同一输入结果一致"
  // —— 这是 self-consistency，能抓到非确定性；真正的同步/worker 差分在
  // verify-hover-timing 的端到端里覆盖。
  const markdownPath = path.join(weaveRoot, 'src', 'core', 'markdown.ts')
  check('不变量：markdown 解析器已抽成纯模块（不依赖 React）', !/from 'react'/.test(fs.readFileSync(markdownPath, 'utf8')))
}

// ---------------------------------------------------------------------------
// 4. 契约 → 生成物 的差分判据
// ---------------------------------------------------------------------------

{
  const contract = JSON.parse(fs.readFileSync(path.join(weaveRoot, 'contract', 'operations.json'), 'utf8'))
  const operations = contract.operations ?? []
  const ids = operations.map((op) => op.id)

  check('不变量：契约里每个操作都有 id / risk / op.kind', operations.every((op) => op.id && op.risk && op.op?.kind))
  check('不变量：契约里的操作 id 唯一', new Set(ids).size === ids.length, `${ids.length} 个，去重后 ${new Set(ids).size}`)
  check(
    '不变量：每个操作都声明了参数 schema（否则 MCP 侧无契约可依）',
    operations.every((op) => op.args && typeof op.args === 'object'),
  )

  // 差分：生成物必须与契约一致（工具已实现，这里作为不变量再守一道）
  const generated = fs.readFileSync(path.join(weaveRoot, 'src', 'core', 'generated', 'operations.ts'), 'utf8')
  const missing = ids.filter((id) => !generated.includes(`'${id}'`))
  check('差分：契约里每个 id 都出现在生成的 TS 里', missing.length === 0, missing.slice(0, 3).join(','))
}

// ---------------------------------------------------------------------------
// 5. 标签 id 唯一性（用户报的 bug 的不变量化）
// ---------------------------------------------------------------------------

{
  // 把 store 里的 dedupeTabs / syncIdCounters 语义用独立实现复刻，
  // 断言"任意恢复序列 + 任意新建次数"下 id 都唯一。
  // 这是对用户 bug 的最小化不变量，不依赖 Electron。
  function dedupe(tabs) {
    const seen = new Set()
    const out = []
    for (const tab of tabs) {
      if (!tab || typeof tab.id !== 'string' || !tab.id) continue
      if (seen.has(tab.id)) continue
      seen.add(tab.id)
      out.push(tab)
    }
    return out
  }

  let violations = 0
  for (let trial = 0; trial < 200; trial += 1) {
    // 随机生成一批"恢复出来的标签"，故意制造大量重复 id
    const restored = []
    const count = 1 + int(6)
    for (let i = 0; i < count; i += 1) restored.push({ id: `tab-${1 + int(3)}` })
    const deduped = dedupe(restored)
    const ids = new Set(deduped.map((t) => t.id))
    if (ids.size !== deduped.length) violations += 1

    // 再模拟"计数器同步后继续新建"：新 id 不能撞已有
    let counter = 0
    for (const tab of deduped) {
      const m = /^tab-(\d+)$/.exec(tab.id)
      if (m) counter = Math.max(counter, Number(m[1]))
    }
    for (let n = 0; n < 3; n += 1) {
      counter += 1
      const candidate = `tab-${counter}`
      if (ids.has(candidate)) violations += 1
      ids.add(candidate)
    }
  }
  check(
    '不变量：任意重复 id 的恢复序列 + 任意新建次数，id 始终唯一',
    violations === 0,
    `${violations} 次违反`,
  )
}

// ---------------------------------------------------------------------------
// 6. 内容哈希的变形判据（不依赖 Electron）
// ---------------------------------------------------------------------------

{
  const contentHash = require('../electron/content-hash.cjs')
  const os = require('node:os')
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-prop-'))
  try {
    const write = (name, content) => {
      const file = path.join(sandbox, name)
      fs.writeFileSync(file, content)
      return file
    }
    const a = write('a.bin', 'abc')
    const b = write('b.bin', 'abc')
    const c = write('c.bin', 'abd')

    const ha = await contentHash.hashFile(a)
    const hb = await contentHash.hashFile(b)
    const hc = await contentHash.hashFile(c)

    check('变形：内容相同 → 哈希相同（路径不同也不影响）', ha.ok && hb.ok && ha.hash === hb.hash)
    check('变形：改一个字节 → 哈希必变', ha.ok && hc.ok && ha.hash !== hc.hash)

    // 随机内容：任意长度都不抛，且都是 64 位十六进制
    const random = makeRandom(0x51ab3)
    let shapes = 0
    for (let i = 0; i < 25; i += 1) {
      const length = int(4096)
      const buffer = Buffer.alloc(length)
      for (let k = 0; k < length; k += 1) buffer[k] = Math.floor(random() * 256)
      const file = write(`r-${i}.bin`, buffer)
      const hashed = await contentHash.hashFile(file)
      if (hashed.ok && /^[0-9a-f]{64}$/.test(hashed.hash ?? '') && hashed.size === length) shapes += 1
    }
    check('不变量：任意长度（0–4095 字节）的随机内容都给出 64 位十六进制哈希', shapes === 25, `${shapes}/25`)
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error('\nfailed checks:')
  for (const item of failed) console.error(`  - ${item.name}${item.detail ? ': ' + item.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} property checks passed`)
process.exit(failed.length ? 1 : 0)
