import { app } from 'electron'
import { existsSync, writeFileSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'

/**
 * 基准专用主进程探针（PORTIX_BENCH_PROBE=1 才加载）。
 *
 * 只在上报文件里写数字，不参与业务判断，也不产生遥测/网络请求。
 * 事件循环延迟用 monitorEventLoopDelay 与 10ms 定时器漂移双重采样：
 * 前者看 libuv 的延迟分布，后者能抓到「定时器被长任务整体推迟」的情况。
 *
 * `PORTIX_BENCH_PROBE_START` 是启动标记文件：基准脚本在真正点开回放前
 * 才创建它。之前先把应用启动/首屏渲染的停顿也算进结果，候选会被误伤。
 */
export function startPerfProbe(): void {
  const out = process.env.PORTIX_BENCH_PROBE_OUT
  if (!out) return
  const startMarker = process.env.PORTIX_BENCH_PROBE_START

  const histogram = monitorEventLoopDelay({ resolution: 10 })
  histogram.enable()
  let active = !startMarker
  let maxTimerDriftMs = 0
  let last = performance.now()
  const interval = 10
  const cpuSamples: number[] = []
  const wsSamples: number[] = []
  let peakWorkingSet = 0

  const sample = (): void => {
    if (!active) return
    const now = performance.now()
    const drift = now - last - interval
    if (drift > maxTimerDriftMs) maxTimerDriftMs = drift
    last = now
  }
  const timer = setInterval(sample, interval)
  timer.unref?.()

  const sampleProcesses = (): void => {
    if (!active) return
    try {
      let cpu = 0
      let workingSet = 0
      for (const metric of app.getAppMetrics()) {
        cpu += metric.cpu?.percentCPUUsage || 0
        workingSet += (metric.memory?.workingSetSize || 0) * 1024
      }
      cpuSamples.push(cpu)
      wsSamples.push(workingSet)
      if (workingSet > peakWorkingSet) peakWorkingSet = workingSet
    } catch {
      /* 退出阶段 app.getAppMetrics 可能不可用 */
    }
  }
  const processTimer = setInterval(sampleProcesses, 200)
  processTimer.unref?.()

  const reset = (): void => {
    histogram.reset()
    maxTimerDriftMs = 0
    last = performance.now()
    cpuSamples.length = 0
    wsSamples.length = 0
    peakWorkingSet = 0
    active = true
  }

  let watcher: NodeJS.Timeout | null = null
  if (startMarker) {
    watcher = setInterval(() => {
      if (!existsSync(startMarker)) return
      reset()
      if (watcher) clearInterval(watcher)
      watcher = null
    }, 50)
    watcher.unref?.()
  }

  const write = (): void => {
    if (!active) return
    const mean = (values: number[]): number | null =>
      values.length ? values.reduce((acc, value) => acc + value, 0) / values.length : null
    const max = (values: number[]): number | null =>
      values.length ? Math.max(...values) : null
    try {
      writeFileSync(
        out,
        JSON.stringify({
          at: new Date().toISOString(),
          pid: process.pid,
          maxEventLoopDelayMs: histogram.max / 1e6,
          p99EventLoopDelayMs: histogram.percentile(99) / 1e6,
          maxTimerDriftMs,
          maxStallMs: Math.max(histogram.max / 1e6, maxTimerDriftMs),
          counts: histogram.count,
          cpuAvgPercent: mean(cpuSamples),
          cpuMaxPercent: max(cpuSamples),
          peakRssMb: peakWorkingSet / 1024 / 1024,
          meanRssMb: mean(wsSamples) === null ? null : (mean(wsSamples) as number) / 1024 / 1024,
          processSamples: cpuSamples.length
        })
      )
    } catch {
      /* 基准探针失败不能影响应用 */
    }
  }

  // Electron 被强杀时 SIGTERM 不一定有机会跑；1 秒一次的检查点是保底。
  const flush = setInterval(write, 500)
  flush.unref?.()
  process.on('SIGTERM', () => {
    write()
    clearInterval(timer)
    clearInterval(processTimer)
    clearInterval(flush)
    if (watcher) clearInterval(watcher)
    histogram.disable()
  })
  app.on('will-quit', () => {
    write()
    clearInterval(timer)
    clearInterval(processTimer)
    clearInterval(flush)
    if (watcher) clearInterval(watcher)
    histogram.disable()
  })
}
