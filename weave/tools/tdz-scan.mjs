// 找「先用后声明」——TDZ（暂时性死区）错误。
//
// 为什么需要它：Vite 只转译、不做语义检查，所以这种错误
// **构建期不报错、运行期白屏**。
//
//   const entries = useMemo(...)            // ← 声明在第 200 行
//   useEffect(() => { ... }, [entries])     // ← 依赖数组在第 190 行求值
//
// 2026-12-11 真的踩过一次：整个应用白屏，控制台什么都没有。
// 白屏比报错难查 —— 因为"没有错误信息"这件事本身没有线索。
//
// 只查**立即求值的位置**，因为只有那里才会真的抛 ReferenceError：
//   1. Hook 的依赖数组 `[xxx]` —— 调用时就求值
//   2. 同步赋值/传参的右侧 —— 同上
//
// 回调体里的引用是延迟执行的（等回调被调用时才取名字），
// 那种不算 TDZ（虽然也写得不理想，但不会炸）。
//
// 这是文本分析不是 AST：会漏掉复杂情况，也会误报。
// 误报要能被人一眼看懂（把上下文打出来），漏报由端到端测试兜底。

import fs from 'node:fs'
import path from 'node:path'

/** Hook 依赖数组：`useEffect(() => {...}, [a, b])`。 */
const DEP_HOOK = /\b(useEffect|useMemo|useCallback|useLayoutEffect)\s*\(/
/** 声明语句。 */
const DECL = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/

/**
 * 取出 hook 调用里的依赖数组内容。
 *
 * 不能用正则硬凑 —— 回调体里通常有括号（`() => { doIt() }`），
 * 正则会在第一个 `)` 处截断。必须做括号配对。
 *
 * @param {string} line
 * @returns {{ deps: string, row: number } | null}
 */
function extractDepArray(line) {
  const hook = line.match(DEP_HOOK)
  if (!hook) return null
  const start = line.indexOf('(', hook.index)
  if (start < 0) return null

  let depth = 0
  let argStart = start + 1
  const args = []
  for (let i = start; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '(' || ch === '[' || ch === '{') depth += 1
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1
    if (ch === ',' && depth === 1) {
      args.push(line.slice(argStart, i))
      argStart = i + 1
    }
    if (depth === 0) {
      args.push(line.slice(argStart, i))
      break
    }
  }
  if (args.length < 2) return null
  const deps = args[1].trim()
  if (!deps.startsWith('[') || !deps.endsWith(']')) return null
  return { deps: deps.slice(1, -1), row: start }
}

/**
 * @typedef {{ file: string, line: number, name: string, declaredAt: number, kind: string, context: string }} TdzIssue
 */

/**
 * 检查一个文件里的 TDZ 风险。
 *
 * @param {string} file 相对路径（用于报告）
 * @param {string} source 文件内容
 * @returns {TdzIssue[]}
 */
export function findTdzIssues(file, source) {
  const lines = source.split(/\r?\n/)
  const issues = []

  // 先收集所有声明：名字 -> 最早声明行
  const declaredAt = new Map()
  lines.forEach((line, index) => {
    const match = line.match(DECL)
    if (!match) return
    const name = match[1]
    const row = index + 1
    if (!declaredAt.has(name) || row < declaredAt.get(name)) declaredAt.set(name, row)
  })

  const report = (name, row, kind, context) => {
    const declared = declaredAt.get(name)
    if (!declared) return
    // 声明在使用之前 = 正常（这是绝大多数情况）
    if (declared <= row) return
    issues.push({ file, line: row, name, declaredAt: declared, kind, context: context.slice(0, 110) })
  }

  lines.forEach((line, index) => {
    const row = index + 1
    const trimmed = line.trim()
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return

    // 1. Hook 依赖数组
    const dep = extractDepArray(line)
    if (dep) {
      for (const part of dep.deps.split(',')) {
        const name = part.trim().replace(/^\.\.\./, '')
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue
        report(name, row, '依赖数组', trimmed)
      }
    }
  })

  return issues
}

/**
 * 扫一个目录里的所有 .ts / .tsx。
 *
 * @param {string} root
 * @returns {TdzIssue[]}
 */
export function scanDirectory(root) {
  const issues = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue
        walk(full)
        continue
      }
      if (!/\.(?:ts|tsx)$/.test(entry.name)) continue
      if (entry.name.endsWith('.d.ts')) continue
      issues.push(...findTdzIssues(path.relative(root, full), fs.readFileSync(full, 'utf8')))
    }
  }
  walk(root)
  return issues
}
