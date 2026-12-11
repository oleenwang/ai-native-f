// TDZ 扫描器的验收。
//
// 这个扫描器是**文本分析**，不是 AST —— 所以必须证明它能抓到真问题、
// 且不误报真代码。误报会让大家开始忽略它，忽略了就等于没有。

import { findTdzIssues } from './tdz-scan.mjs'

let failures = 0
let passed = 0
const check = (label, ok, detail = '') => {
  if (ok) { passed += 1; return }
  failures += 1
  console.log(`FAIL  ${label}${detail ? '  -- ' + detail : ''}`)
}

const names = (source) => findTdzIssues('t.tsx', source).map((issue) => issue.name)

// ---- 能抓到真问题 ----
check(
  '抓到依赖数组里先用后声明',
  names(`
function C() {
  useEffect(() => { doIt() }, [entries])
  const entries = useMemo(() => [], [])
}
`).includes('entries'),
)
check(
  '抓到回调体里有括号的情况',
  names(`
function C() {
  useEffect(() => { doIt() }, [entries])
  const entries = useMemo(() => [], [])
}
`).length === 1,
)
check(
  '抓到多个依赖里的每一个',
  names(`
function C() {
  useEffect(() => { doIt() }, [a, b])
  const b = 1
  const a = 2
}
`).sort().join(',') === 'a,b',
)
check(
  '抓到 useMemo 的依赖',
  names(`
function C() {
  const v = useMemo(() => [], [dep])
  const dep = 1
}
`).includes('dep'),
)

// ---- 不误报 ----
check(
  '声明在前不报',
  names(`
function C() {
  const entries = useMemo(() => [], [])
  useEffect(() => { doIt() }, [entries])
}
`).length === 0,
)
check(
  '外部变量不报',
  names(`
function C() {
  useEffect(() => { doIt() }, [entries])
}
`).length === 0,
)
check(
  '注释里的名字不报',
  names(`
function C() {
  // useEffect(() => {}, [entries])
  const entries = 1
}
`).length === 0,
)
check(
  '成员访问不报（foo.entries 不是 entries）',
  names(`
function C() {
  useEffect(() => { doIt() }, [foo.entries])
  const entries = 1
}
`).length === 0,
)
check(
  '字符串里的名字不报',
  names(`
function C() {
  const s = 'entries'
  useEffect(() => { doIt() }, [s])
}
`).length === 0,
)

const total = passed + failures
console.log(`${passed}/${total} tdz checks passed`)
process.exit(failures === 0 ? 0 : 1)
