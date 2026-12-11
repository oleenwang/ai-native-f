// 全局快速搜索的逻辑验收（small 层：纯函数，不起 Electron）。
//
// 对着 Pulse 的描述写：
//   "查找文件、常用目录和开始菜单应用"
//   "快速搜索中按 Shift+Enter，将关键词、范围和筛选一起带入主界面"

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { search, groupHits } from '../src/core/quick-search.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
void here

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

const bookmarks = [
  { id: 'b1', label: '项目资料', location: { kind: 'files', path: 'D:/项目' } },
  { id: 'b2', label: '设计稿', location: { kind: 'files', path: 'D:/设计' } },
]
const apps = [
  { name: 'Google Chrome', command: 'C:/menu/chrome.lnk' },
  { name: 'Notepad++', command: 'C:/menu/npp.lnk' },
]
const files = [
  { path: 'D:/资料/城市夜景.png', name: '城市夜景.png', directory: 'D:/资料' },
  { path: 'D:/资料/合同.pdf', name: '合同.pdf', directory: 'D:/资料' },
]

// ---- 三类结果都在 ----
{
  // 用一个三类都能匹配上的查询：'e' 命中应用（Chrome），
  // 文件用「城市夜景」的拼音 csyj 单独测。这里用一个宽松查询验证"三类都在"。
  const hits = search('', { bookmarks, apps, files })
  const kinds = new Set(hits.map((hit) => hit.kind))
  check('结果里能同时出现三类', kinds.size === 3, [...kinds].join(','))
}

// ---- 优先级：常用目录 > 应用 > 文件 ----
{
  const hits = search('', { bookmarks, apps, files })
  check('常用目录排在最前', hits[0]?.kind === 'bookmark', hits[0]?.kind)
  const order = hits.map((hit) => hit.kind)
  check('应用的顺序在文件之前', order.indexOf('app') < order.indexOf('file'), order.join(','))
}

// ---- 拼音匹配（复用内核）----
{
  const hits = search('xiangmu', { bookmarks, apps, files })
  check('拼音首字母能命中常用目录（xiangmu → 项目资料）', hits.some((hit) => hit.label === undefined && hit.title === '项目资料'), JSON.stringify(hits.map(h => h.title)))
  const cityHits = search('csyj', { bookmarks, apps, files })
  check('拼音首字母能命中文件（csyj → 城市夜景.png）', cityHits.some((hit) => hit.title === '城市夜景.png'), JSON.stringify(cityHits.map(h => h.title)))
}

// ---- 字面匹配 ----
{
  const hits = search('合同', { bookmarks, apps, files })
  check('中文子串能命中文件', hits.some((hit) => hit.title === '合同.pdf'), JSON.stringify(hits.map(h => h.title)))
  const chrome = search('chrome', { bookmarks, apps, files })
  check('英文不区分大小写', chrome.some((hit) => hit.title === 'Google Chrome'), JSON.stringify(chrome.map(h => h.title)))
}

// ---- 结果带定位信息 ----
{
  const hits = search('项目', { bookmarks, apps, files })
  check('常用目录结果带真实路径', hits[0]?.target === 'D:/项目', String(hits[0]?.target))
  check('常用目录结果带副标题', hits[0]?.subtitle === 'D:/项目', String(hits[0]?.subtitle))
  const fileHit = search('城市夜景', { bookmarks, apps, files })[0]
  check('文件结果带所在目录', fileHit?.subtitle === 'D:/资料', String(fileHit?.subtitle))
}

// ---- 去重与上限 ----
{
  const dupFiles = [...files, { path: 'D:/资料/城市夜景.png', name: '城市夜景.png', directory: 'D:/资料' }]
  const hits = search('城市', { bookmarks, apps, files: dupFiles })
  check('同一目标只出现一次', hits.filter((hit) => hit.target === 'D:/资料/城市夜景.png').length === 1)
  const many = search('', { bookmarks, apps, files: Array.from({ length: 100 }, (_, i) => ({ path: `D:/f${i}.txt`, name: `f${i}.txt` })) })
  check('结果条数受 limit 约束', many.length <= 20, String(many.length))
}

// ---- 分组 ----
{
  const hits = search('', { bookmarks, apps, files })
  const groups = groupHits(hits)
  check('分组顺序是 常用目录 / 应用 / 文件', groups.map((g) => g.kind).join(',') === 'bookmark,app,file', groups.map((g) => g.kind).join(','))
  check('分组有可读标签', groups[0]?.label === '常用目录', groups[0]?.label)
  const empty = groupHits([])
  check('没有结果时没有分组', empty.length === 0)
}

// ---- 空输入 ----
{
  check('没有选项时返回空数组', Array.isArray(search('x')) && search('x').length === 0)
}

const total = passed + failures
console.log(`${passed}/${total} quick-search checks passed`)
process.exit(failures === 0 ? 0 : 1)
