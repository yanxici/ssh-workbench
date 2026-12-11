/*
 * 进度百分比口径。
 *
 * 之前 9 处都在各自组件里手写 Math.round(done / total * 100)：
 * 有的忘了防 total === 0（除零得 NaN，宽度变成 NaN% 整条消失），
 * 有的用 Math.min(100, ...) 有的不用，有的额外写 Math.max(1, ...) 保底可见。
 * 保底可见这件事散落在调用点上，谁漏写谁的进度条在 0.4% 时就看不见。
 * 这里把口径收成一处：除零 / 超界 / 负数 / NaN 都在这里兜住，
 * 保底可见改成显式调用，避免"所有进度条都悄悄从 1% 起步"。
 */

/** 把任意数值压到 0–100；NaN / Infinity / 负数一律归 0。 */
export function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0
  if (n <= 0) return 0
  if (n >= 100) return 100
  return n
}

/**
 * done / total 换算成 0–100 的整数百分比。
 * total <= 0 时没有分母，返回 0（调用方照旧显示「计算中」之类的文案）。
 */
export function percentOf(done: number, total: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return 0
  return Math.round(clampPercent((done / total) * 100))
}

/**
 * 保底可见：把 0 < p < min 的进度抬到 min，让细长进度条在刚开始时也有一小段，
 * 用户能确认「确实在动」。p 为 0 时保持 0 —— 还没开始就不该有填充。
 */
export function withMinVisible(p: number, min = 1): number {
  const v = clampPercent(p)
  if (v <= 0) return 0
  return v < min ? min : v
}
