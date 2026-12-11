// 拼音内核的类型声明。
//
// 内核是 CommonJS（纯 Node、无运行时依赖），渲染层通过 src/core/pinyin.ts
// 这个薄封装用它。TS 对相对路径的模块会去找同名 .d.ts，所以声明就放在旁边。
//
// 为什么内核不改写成 .ts：
//   内核有 29KB 的字表，是**数据**不是逻辑。转成 .ts 会让每次改字表都要
//   重新解析、重新打包，收益为零。

export interface MatchResult {
  /** 是否命中。空查询返回 false —— 过滤场景由调用方特判。 */
  matched: boolean
  /** 命中区间，按顺序。每项是 [start, end)，UTF-16 偏移。 */
  ranges: Array<[number, number]>
}

/**
 * 匹配文本。
 *
 * 支持全拼、首字母、混拼、音节前缀、多音字（同一字出现在多个音节组里，
 * 所以「重庆」既认 chongqing 也认 zhongqing）。
 */
export function match(text: string, query: string): MatchResult

export const STATS: {
  /** 字表里的汉字数。 */
  characters: number
  /** 读音数。 */
  readings: number
  /** 音节数。 */
  syllables: number
  /** 字表字节数。 */
  tableBytes: number
}
