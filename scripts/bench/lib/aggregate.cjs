/** 基准统计：median / p95 / max / CV，全部由原始 run JSON 计算。 */

function finite(values) {
  return values.filter((value) => typeof value === 'number' && Number.isFinite(value))
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[index]
}

function stats(values) {
  const items = finite(values).sort((a, b) => a - b)
  if (items.length === 0) {
    return { n: 0, median: null, p95: null, max: null, min: null, mean: null, cv: null }
  }
  const sum = items.reduce((acc, value) => acc + value, 0)
  const mean = sum / items.length
  const variance =
    items.length > 1
      ? items.reduce((acc, value) => acc + (value - mean) ** 2, 0) / (items.length - 1)
      : 0
  const sd = Math.sqrt(variance)
  return {
    n: items.length,
    median: percentile(items, 0.5),
    p95: percentile(items, 0.95),
    max: items[items.length - 1],
    min: items[0],
    mean,
    cv: mean === 0 ? 0 : sd / mean
  }
}

function summarize(runs, metrics) {
  const out = {}
  for (const metric of metrics) {
    out[metric] = stats(runs.map((run) => run.metrics?.[metric]))
  }
  return out
}

function deltaPercent(baseline, candidate) {
  if (baseline === null || candidate === null || baseline === 0) return null
  return ((candidate - baseline) / baseline) * 100
}

/**
 * 章程第 8 节判定。正确性由调用方先判；这里只处理性能门槛。
 * `better` 指明指标方向：1 越大越好，-1 越小越好。
 */
function decide({ correct, baseline, candidate, primary, threshold, tail, tailLimit = 10 }) {
  if (!correct) return { verdict: 'No-go', reason: 'correctness failed' }
  const b = baseline[primary]
  const c = candidate[primary]
  if (!b || !c || b.median === null || c.median === null) {
    return { verdict: 'No-go', reason: 'missing metric' }
  }
  const change = deltaPercent(b.median, c.median)
  const primaryHit = threshold.direction > 0 ? change >= threshold.percent : change <= -threshold.percent
  if (!primaryHit) return { verdict: 'No-go', reason: `primary ${primary} ${change?.toFixed(1)}%` }
  for (const item of tail) {
    const before = baseline[item.metric]?.p95
    const after = candidate[item.metric]?.p95
    if (before === null || after === null || before === undefined || after === undefined) continue
    const wear = ((after - before) / Math.max(before, 1e-9)) * 100
    if (item.direction > 0 ? wear < -tailLimit : wear > tailLimit) {
      return { verdict: 'Conditional', reason: `${item.metric} p95 ${wear.toFixed(1)}%` }
    }
  }
  return { verdict: 'Go', reason: `${primary} ${change?.toFixed(1)}%` }
}

module.exports = { stats, summarize, deltaPercent, decide }
