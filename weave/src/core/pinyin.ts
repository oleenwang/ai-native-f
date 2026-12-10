// 拼音搜索（渲染层用的薄封装）。
//
// **真正的实现在 electron/search-pinyin.cjs**，那里已经有一套完整的拼音内核：
// 全拼、首字母、混拼、多音字、命中高亮区间，还有一份字库（36KB）。
//
// 为什么是封装而不是重新实现：
//   - 我一度在这里另写了一套（用 pinyin-pro），那是**重复造轮子**：功能更少
//     （没有多音字、没有高亮）、多一个运行时依赖，还让同一个概念有两份行为。
//   - 拼音匹配必须**建索引与查询用同一套规则**，否则召回会莫名其妙地漏。
//     两份实现 = 迟早不一致。
//   - search-pinyin.cjs 是纯 Node、无 electron 依赖，vite 可以直接打包进渲染层。
//
// 渲染层只做一件事：把内核的结果翻译成界面要的形状。

import pinyin from '../../electron/search-pinyin.cjs'

/**
 * 一个文件名是否命中查询。
 *
 * 命中规则（全在内核里）：
 *   - 字面子串：'夜' 命中 '城市夜景'，'city' 命中 'City.png'
 *   - 拼音全拼：'shepin' 命中 '品牌设计'
 *   - 拼音首字母：'ppsj' 命中 '品牌设计'
 *   - 混拼：'ppsh' 之类
 *   - 多音字：'重庆' 的 重 读 chong 也认
 */
export function matchesQuery(name: string, query: string): boolean {
  const needle = String(query ?? '').trim()
  // 空查询 = 不过滤，一切都算命中。内核对空查询返回 matched:false
  // （"空字符串没有匹配任何东西"对搜索是对的，对过滤是错的）。
  if (!needle) return true
  return pinyin.match(name, needle).matched === true
}

/**
 * 命中位置的字符区间（用于高亮）。
 *
 * 内核会给拼音命中的区间，所以「城市夜景」被 csyj 命中时也能标出是哪几个字。
 * 没有命中返回空数组。
 */
export function highlightRanges(name: string, query: string): Array<[number, number]> {
  const result = pinyin.match(name, query)
  return result.matched ? (result.ranges ?? []) : []
}

/**
 * 拼音命中时给界面的一句话提示。
 *
 * 直接命中（字面子串）时返回 null —— 那种情况不需要解释。
 */
export function pinyinHint(name: string, query: string): string | null {
  const needle = String(query ?? '').trim().toLowerCase()
  if (!needle) return null
  const lower = String(name ?? '').toLowerCase()
  if (lower.includes(needle)) return null
  return pinyin.match(name, query).matched ? '拼音匹配' : null
}
