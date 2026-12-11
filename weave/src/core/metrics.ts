/**
 * 界面尺寸常量 —— 从 CSS 令牌读，不在 JS 里另存一份。
 *
 * 为什么要有这个文件：行高曾经在 CSS（`--wg-row-h`）和 JS（`ROW_H = 26`）
 * 各存一份。把 CSS 从 26 改成 28 之后，虚拟滚动的窗口计算还在按 26 算，
 * 于是"回到同一目录恢复滚动位置"差了 21.6px —— 一个肉眼几乎看不出、
 * 但测试能抓到的错位。
 *
 * 这类"同一个数字存两处"的问题是慢性病：改一处不会报错，只会让计算结果
 * 慢慢偏移。所以这里**只有一个来源**：CSS 变量。JS 需要时去读它。
 *
 * 缓存一次：`getComputedStyle` 每行都调用太贵，而主题/尺寸在运行时不会变。
 */

const cache = new Map<string, number>()

/** 读一个 CSS 像素值（`--wg-row-h: 28px` → 28）。 */
export function cssPx(name: string, fallback: number): number {
  const cached = cache.get(name)
  if (cached !== undefined) return cached

  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  const value = Number.parseFloat(raw)
  const resolved = Number.isFinite(value) && value > 0 ? value : fallback
  cache.set(name, resolved)
  return resolved
}

/**
 * 详细视图的行高。
 *
 * 必须和 CSS 的 `--wg-row-h` 一致 —— 虚拟滚动用它算窗口、滚动恢复用它
 * 还原位置，差 2px 就会让"回到原处"偏移。
 */
export function rowHeight(): number {
  return cssPx('--wg-row-h', 28)
}
