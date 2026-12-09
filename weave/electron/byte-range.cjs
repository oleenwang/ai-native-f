// HTTP Range 解析（从 main.cjs 抽出来）。
//
// 为什么要独立成模块：它现在被 `weave-file://` 协议用来支持视频拖动进度条，
// 是"字节范围读取"这个能力的核心判据，但内联在 main.cjs 里就没法单独跑
// 变异测试（main.cjs 起 Electron 才能测）。抽出来之后：
//   1. 纯函数，零依赖，毫秒级测试
//   2. 可以进 Stryker 的 mutate 列表，用变异得分保证它真的被测过
//
// 语义按 RFC 7233：
//   bytes=0-1023      206，前 1024 字节
//   bytes=500-        206，从 500 到结尾
//   bytes=-500        206，最后 500 字节
//   bytes=10-5        非法 → 忽略 Range，回 200 整份
//   bytes=999999-...  起点越界 → 416
// 拿不准的一律 'ignore'（回 200 整份），因为"多传一些"比"传错片段"安全。
function parseByteRange(header, size) {
  const text = String(header ?? '').trim()
  if (!text) return { kind: 'none' }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(text)
  if (!match) return { kind: 'ignore' }
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return { kind: 'ignore' }

  if (!rawStart) {
    // 后缀范围 `bytes=-N`：最后 N 个字节。Chromium 读 WebM 的 Cues 时会用这种。
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix)) return { kind: 'ignore' }
    if (suffix <= 0) return { kind: 'unsatisfiable' }
    if (size === 0) return { kind: 'unsatisfiable' }
    return { kind: 'range', start: Math.max(0, size - suffix), end: size - 1 }
  }

  const start = Number(rawStart)
  const end = rawEnd ? Number(rawEnd) : size - 1
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { kind: 'ignore' }
  if (end < start) return { kind: 'ignore' }
  if (start >= size) return { kind: 'unsatisfiable' }
  return { kind: 'range', start, end: Math.min(end, size - 1) }
}
module.exports = { parseByteRange }