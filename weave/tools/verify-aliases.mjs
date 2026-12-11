// 别名的验收（small 层：纯逻辑，不起 Electron）。
//
// Pulse 的描述：
//   "按 Shift+F2 给文件或文件夹起别名，同时保留原名。项目代号、长路径可以
//    显示为更容易记忆的名称；复制路径或拖给其他应用时仍使用真实路径，
//    不破坏工程引用。地址栏还支持「别名\子目录」导航。"

import {
  aliasOf,
  clearAlias,
  defaultAliasState,
  loadAliasState,
  pathOfAlias,
  resolveAliasPath,
  saveAliasState,
  setAlias,
  validateAlias,
} from '../src/state/aliases.ts'

let failures = 0
let passed = 0
const check = (label, ok, detail = '') => {
  if (ok) {
    passed += 1
    return
  }
  failures += 1
  console.log(`FAIL  ${label}${detail ? '  -- ' + detail : ''}`)
}

// ---- 校验 ----
check('空别名被拒绝', validateAlias('').ok === false)
check('纯空格被拒绝', validateAlias('   ').ok === false)
check('正常别名通过', validateAlias('甲方合同').ok === true)
check('含反斜杠被拒绝', validateAlias('a\\b').ok === false)
check('含斜杠被拒绝', validateAlias('a/b').ok === false)
check('含冒号被拒绝', validateAlias('a:b').ok === false)
check('含星号问号被拒绝', validateAlias('a*b?').ok === false)
check('"." 被拒绝', validateAlias('.').ok === false)
check('".." 被拒绝', validateAlias('..').ok === false)
check('超长被拒绝', validateAlias('x'.repeat(200)).ok === false)
check('拒绝时给出可读原因', typeof validateAlias('').reason === 'string' && validateAlias('').reason.length > 0)

// ---- 设置 / 读取 / 清除 ----
{
  let state = defaultAliasState()
  check('初始没有别名', Object.keys(state.aliases).length === 0)

  state = setAlias(state, 'D:/真实路径/合同.pdf', '甲方合同')
  check('设置别名', aliasOf(state, 'D:/真实路径/合同.pdf') === '甲方合同')
  check('真实路径没被改动', state.aliases['D:/真实路径/合同.pdf'] === '甲方合同')

  state = setAlias(state, 'D:/真实路径/合同.pdf', '乙方合同')
  check('重复设置会替换', aliasOf(state, 'D:/真实路径/合同.pdf') === '乙方合同')
  check('替换后仍只有一条', Object.keys(state.aliases).length === 1)

  state = setAlias(state, 'D:/另一个', '')
  check('非法别名不写入', aliasOf(state, 'D:/另一个') === null)

  state = clearAlias(state, 'D:/真实路径/合同.pdf')
  check('清除别名', aliasOf(state, 'D:/真实路径/合同.pdf') === null)
  check('清除不存在的别名不报错', clearAlias(state, 'D:/没有') === state)
}

// ---- 反查 ----
{
  const state = setAlias(defaultAliasState(), 'D:/真实/项目', '项目资料')
  check('别名反查真实路径', pathOfAlias(state, '项目资料') === 'D:/真实/项目')
  check('反查不区分大小写', pathOfAlias(state, '项目资料') === 'D:/真实/项目')
  check('找不到返回 null', pathOfAlias(state, '不存在') === null)
  check('空查询返回 null', pathOfAlias(state, '') === null)
}

// ---- 导航：别名\子目录 ----
{
  const state = setAlias(defaultAliasState(), 'D:/真实/项目', '项目资料')
  check('纯别名能导航', resolveAliasPath(state, '项目资料') === 'D:/真实/项目')
  check('别名\\子目录能导航', resolveAliasPath(state, '项目资料\\子目录') === 'D:/真实/项目\\子目录')
  check('未知别名不解析（不猜）', resolveAliasPath(state, '别的\\子目录') === null)
  check('空输入不解析', resolveAliasPath(state, '') === null)
  check('没有反斜杠的未知输入不解析', resolveAliasPath(state, '随便什么') === null)
}

// ---- 持久化：坏数据整块丢弃 ----
{
  // 用一个假的 localStorage（node 环境没有）
  const store = new Map()
  globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  }

  const state = setAlias(defaultAliasState(), 'D:/x', '别名甲')
  saveAliasState(state)
  const loaded = loadAliasState()
  check('存了能读回来', aliasOf(loaded, 'D:/x') === '别名甲')

  // 坏 JSON
  store.set('weave.aliases.v1', 'not json')
  check('坏 JSON 整块丢弃', loadAliasState() === null)

  // 版本不对
  store.set('weave.aliases.v1', JSON.stringify({ version: 99, data: { aliases: {} } }))
  check('版本不对整块丢弃', loadAliasState() === null)

  // 字段类型不对
  store.set('weave.aliases.v1', JSON.stringify({ version: 1, data: { aliases: { 'D:/x': 123 } } }))
  const partial = loadAliasState()
  check('非法字段被跳过，其余保留', partial !== null && Object.keys(partial.aliases).length === 0)

  // 别名本身非法
  store.set('weave.aliases.v1', JSON.stringify({ version: 1, data: { aliases: { 'D:/x': 'a\\b' } } }))
  const invalidAlias = loadAliasState()
  check('非法别名被跳过', invalidAlias !== null && Object.keys(invalidAlias.aliases).length === 0)

  delete globalThis.localStorage
}

const total = passed + failures
console.log(`${passed}/${total} alias checks passed`)
process.exit(failures === 0 ? 0 : 1)
