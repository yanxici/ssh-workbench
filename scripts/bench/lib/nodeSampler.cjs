const { monitorEventLoopDelay } = require('node:perf_hooks')

/**
 * Node 单进程场景的统一采样器（ZMODEM 回环 / TFTP 回环）。
 *
 * 口径与 Electron 探针一致：200ms 一次 CPU/RSS，10ms 定时器漂移 +
 * monitorEventLoopDelay 双重停顿。这里没有子进程，进程树就是本进程；
 * 若未来跑多进程，把 rss/cpu 换成树采样即可，指标名不变。
 */
class NodeSampler {
  constructor({ intervalMs = 200 } = {}) {
    this.intervalMs = intervalMs
    this.cpuSamples = []
    this.rssSamples = []
    this.histogram = monitorEventLoopDelay({ resolution: 10 })
    this.histogram.enable()
    this.maxTimerDriftMs = 0
    this.lastTick = performance.now()
    this.lastCpu = process.cpuUsage()
    this.lastAt = process.hrtime.bigint()
    this.timer = null
  }

  start() {
    this.timer = setInterval(() => {
      const now = performance.now()
      const drift = now - this.lastTick - 10
      if (drift > this.maxTimerDriftMs) this.maxTimerDriftMs = drift
      this.lastTick = now

      const cpu = process.cpuUsage()
      const at = process.hrtime.bigint()
      const wallUs = Number(at - this.lastAt) / 1000
      const usedUs = cpu.user + cpu.system - (this.lastCpu.user + this.lastCpu.system)
      if (wallUs > 0) this.cpuSamples.push((usedUs / wallUs) * 100)
      this.lastCpu = cpu
      this.lastAt = at
      this.rssSamples.push(process.memoryUsage().rss)
    }, this.intervalMs)
    this.timer.unref?.()
    return this
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.histogram.disable()
    const mean = (values) =>
      values.length ? values.reduce((acc, value) => acc + value, 0) / values.length : null
    return {
      cpuAvgPercent: mean(this.cpuSamples),
      cpuMaxPercent: this.cpuSamples.length ? Math.max(...this.cpuSamples) : null,
      peakRssMb: this.rssSamples.length
        ? Math.max(...this.rssSamples) / 1024 / 1024
        : process.memoryUsage().rss / 1024 / 1024,
      meanRssMb: this.rssSamples.length
        ? mean(this.rssSamples) / 1024 / 1024
        : process.memoryUsage().rss / 1024 / 1024,
      maxEventLoopDelayMs: this.histogram.max / 1e6,
      p99EventLoopDelayMs: this.histogram.percentile(99) / 1e6,
      maxTimerDriftMs: this.maxTimerDriftMs,
      maxStallMs: Math.max(this.histogram.max / 1e6, this.maxTimerDriftMs),
      samples: this.cpuSamples.length
    }
  }
}

module.exports = { NodeSampler }
