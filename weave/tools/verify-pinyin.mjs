// 拼音搜索的验收。
//
// 这些断言直接对着"Pulse 的招牌能力"写：
//   在当前文件夹里输入 `sh`，也能筛出「品牌设计」「城市夜景」「山湖晨雾」
//
// 拼音模块是纯函数，所以这一层是 small（毫秒级、不碰磁盘、不起 Electron）。

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { matchesQuery, highlightRanges, pinyinHint } from '../src/core/pinyin.ts'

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

// ---- 命中判定：直接子串 ----
check('字面子串：夜 -> 城市夜景', matchesQuery('城市夜景', '夜'))
check('英文不区分大小写：city -> City.png', matchesQuery('City.png', 'city'))
check('扩展名算名字的一部分：pdf -> report.pdf', matchesQuery('report.pdf', 'pdf'))
check('空查询命中一切', matchesQuery('任意', ''))
check('不命中返回 false', matchesQuery('城市夜景', 'xyz') === false)

// ---- 全拼（Pulse 说的"拼音也能找"）----
check('全拼：chengshiyejing -> 城市夜景', matchesQuery('城市夜景', 'chengshiyejing'))
check('全拼前缀：chengshi -> 城市', matchesQuery('城市夜景', 'chengshi'))
check('全拼：pinpai -> 品牌', matchesQuery('品牌设计', 'pinpai'))

// ---- 首字母（Pulse 说的"首字母"）----
check('首字母：csyj -> 城市夜景', matchesQuery('城市夜景', 'csyj'))
check('首字母：ppsj -> 品牌设计', matchesQuery('品牌设计', 'ppsj'))
check('首字母：shcw -> 山湖晨雾', matchesQuery('山湖晨雾', 'shcw'))

// ---- Pulse 的原话：输入 sh 能筛出这三个 ----
check('sh -> 品牌设计', matchesQuery('品牌设计', 'sh'))
check('sh -> 城市夜景', matchesQuery('城市夜景', 'sh'))
check('sh -> 山湖晨雾', matchesQuery('山湖晨雾', 'sh'))

// ---- 混拼（音节前缀）----
check('混拼：pinshe 或 she 之一能命中品牌设计', matchesQuery('品牌设计', 'she') || matchesQuery('品牌设计', 'pinshe'))

// ---- 多音字（内核的价值所在）----
check('多音字：重庆 认 chongqing', matchesQuery('重庆', 'chongqing'))
check('多音字：重庆 也认 zhongqing', matchesQuery('重庆', 'zhongqing'))
check('多音字：长大 认 zhangda', matchesQuery('长大', 'zhangda'))
check('多音字：长大 也认 changda', matchesQuery('长大', 'changda'))

// ---- 高亮区间 ----
check('字面命中给出区间', highlightRanges('城市夜景', '夜').length === 1, JSON.stringify(highlightRanges('城市夜景', '夜')))
check('拼音命中也给出区间（标得出是哪几个字）', highlightRanges('城市夜景', 'csyj').length >= 1, JSON.stringify(highlightRanges('城市夜景', 'csyj')))
check('不命中没有区间', highlightRanges('城市夜景', 'zzz').length === 0)

// ---- 提示 ----
check('拼音命中给出提示', pinyinHint('城市夜景', 'csyj') === '拼音匹配', String(pinyinHint('城市夜景', 'csyj')))
check('字面命中不提示（避免噪音）', pinyinHint('城市夜景', '夜') === null)
check('不命中不提示', pinyinHint('城市夜景', 'zzz') === null)
/* 计数输出：回归靠正则 `(\d+)/(\d+) ... checks passed` 解析结果，
 * 格式必须统一，否则会被当成"0/0 失败"（这个坑踩过一次）。 */
const total = passed + failures
console.log(`${passed}/${total} pinyin checks passed`)
process.exit(failures === 0 ? 0 : 1)
