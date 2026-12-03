const { spawn } = require('node:child_process')
const path = require('node:path')

/**
 * 采样指定 PID 的整个进程树。
 *
 * 用常驻 pwsh 而不是每次 spawn：200ms 一次、跑几十秒时，进程启动开销
 * 会自己变成被测系统的一部分。脚本只读 Win32_Process，不注入目标进程。
 */
class ProcessTreeSampler {
  constructor(rootPid, { intervalMs = 200, durationSec = 0 } = {}) {
    this.rootPid = rootPid
    this.intervalMs = intervalMs
    this.durationSec = durationSec
    this.samples = []
    this.stderr = ''
    this.child = null
  }

  start() {
    const script = path.join(__dirname, 'sample-tree.ps1')
    this.child = spawn(
      'pwsh',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        script,
        '-RootPid',
        String(this.rootPid),
        '-IntervalMs',
        String(this.intervalMs),
        '-DurationSec',
        String(this.durationSec)
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let buffer = ''
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        try {
          this.samples.push(JSON.parse(line))
        } catch {
          /* 忽略半行/坏行 */
        }
      }
    })
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8')
    })
    this.done = new Promise((resolve) => {
      this.child.on('exit', () => resolve())
      this.child.on('error', () => resolve())
    })
    return this
  }

  async stop() {
    if (!this.child) return this.result()
    try {
      this.child.kill()
    } catch {
      /* ignore */
    }
    await this.done
    return this.result()
  }

  result() {
    const cpu = this.samples
      .map((sample) => sample.cpuPercent)
      .filter((value) => typeof value === 'number' && Number.isFinite(value))
    const ws = this.samples
      .map((sample) => sample.workingSetBytes)
      .filter((value) => typeof value === 'number' && Number.isFinite(value))
    return {
      sampleCount: this.samples.length,
      cpuSamples: cpu,
      peakWorkingSetBytes: ws.length ? Math.max(...ws) : 0,
      meanWorkingSetBytes: ws.length ? ws.reduce((a, b) => a + b, 0) / ws.length : 0,
      stderr: this.stderr.slice(-4000)
    }
  }
}

module.exports = { ProcessTreeSampler }
