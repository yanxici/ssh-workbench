import { EventEmitter } from 'node:events'
import type { Client } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MetricsSampler } from '../../src/main/ssh/metrics'
import { sessionManager } from '../../src/main/ssh/sessionManager'
import {
  METRICS_SAMPLE_COMMAND,
  METRICS_STREAM_COMMAND,
  parseSample,
  splitMetricsFrames
} from '../../src/main/util/parseProcSample'

vi.mock('../../src/main/ssh/sessionManager', () => ({
  sessionManager: { getClient: vi.fn(), statusOf: vi.fn(), kindOf: () => 'ssh' }
}))

const FRAME1 = [
  'cpu  123456 234 45678 987654 12345 0 789 0 0 0',
  '0.15 0.10 0.05 2/345 6789',
  [
    'MemTotal:        2048000 kB',
    'MemFree:          200000 kB',
    'MemAvailable:    1536000 kB',
    'Buffers:           30000 kB',
    'Cached:           400000 kB'
  ].join('\n'),
  [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo:  100000    1000    0    0    0     0          0         0   100000    1000    0    0    0     0       0          0',
    '  eth0: 12345678    9000    0    0    0     0          0         0  87654321    8000    0    0    0     0       0          0',
    ' wlan0:  1000000    500    0    0    0     0          0         0    500000     400    0    0    0     0       0          0'
  ].join('\n'),
  '/dev/root      1024000  512000  512000  50% /',
  '45000'
].join('\n@@@\n')

const FRAME2 = [
  'cpu  124456 234 45878 988654 12345 0 789 0 0 0',
  '0.20 0.12 0.06 1/345 6790',
  [
    'MemTotal:        2048000 kB',
    'MemFree:          100000 kB',
    'MemAvailable:    1024000 kB',
    'Buffers:           30000 kB',
    'Cached:           400000 kB'
  ].join('\n'),
  [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo:  200000    2000    0    0    0     0          0         0   100000    1000    0    0    0     0       0          0',
    '  eth0: 12445678    9100    0    0    0     0          0         0  87754321    8100    0    0    0     0       0          0',
    ' wlan0:  1000000    500    0    0    0     0          0         0    500000     400    0    0    0     0       0          0'
  ].join('\n'),
  '/dev/root      1024000  512000  512000  50% /',
  '46500'
].join('\n@@@\n')

const T0 = 1_800_000_000_000

describe('parseProcSample', () => {
  it('第 1 帧无基准解析与第 2 帧差分计算（排除 lo）', () => {
    const first = parseSample(FRAME1, null, T0)
    expect(first.snapshot).not.toBeNull()
    expect(first.metrics.cpuPercent).toBeUndefined()
    expect(first.metrics.netRxKbps).toBeUndefined()
    expect(first.metrics.memPercent).toBe(25)
    expect(first.metrics.memUsedMb).toBe(500)
    expect(first.metrics.memTotalMb).toBe(2000)
    expect(first.metrics.diskPercent).toBe(50)
    expect(first.metrics.diskUsedGb).toBe(0.5)
    expect(first.metrics.diskTotalGb).toBe(1)
    expect(first.metrics.tempC).toBe(45)
    expect(first.metrics.load1).toBe(0.2)
    expect(first.snapshot?.cpuTotal).toBe(1170156)
    expect(first.snapshot?.cpuIdle).toBe(999999)
    expect(first.snapshot?.netRx).toBe(13345678)

    const second = parseSample(FRAME2, first.snapshot, T0 + 2000)
    expect(second.metrics.cpuPercent).toBe(54.5)
    expect(second.metrics.netRxKbps).toBe(48.8)
    expect(second.metrics.netTxKbps).toBe(48.8)
    expect(second.metrics.netRxKbps).not.toBe(97.7)
    expect(second.metrics.memPercent).toBe(50)
    expect(second.snapshot?.cpuTotal).toBe(1172356)
  })

  it('MemAvailable 缺失时回退 MemFree+Buffers+Cached 且无温度时缺省', () => {
    const frame = [
      'cpu  1 1 1 1 1 0 0 0 0 0',
      '0.00',
      [
        'MemTotal:        1000000 kB',
        'MemFree:          200000 kB',
        'Buffers:           50000 kB',
        'Cached:           250000 kB'
      ].join('\n'),
      '',
      '/dev/sda1  500000  100000  400000  20% /'
    ].join('\n@@@\n')
    const { metrics } = parseSample(frame, null, T0)
    expect(metrics.memPercent).toBe(50)
    expect(metrics.tempC).toBeUndefined()
  })

  it('畸形与空输入安全返回无脏值', () => {
    const bad = parseSample('garbage@@@bad@@@\n@@@\nmalformed@@@\n@@@\nnot-a-number', null, T0)
    expect(bad.snapshot).toBeNull()
    expect(bad.metrics.cpuPercent).toBeUndefined()
    expect(bad.metrics.memPercent).toBeUndefined()

    expect(parseSample('', null, T0).snapshot).toBeNull()
  })

  it('BusyBox 6 列与 LVM 5 列折行 df 变体解析正确', () => {
    const busybox = [
      'cpu  1 1 1 1 1 0 0 0 0 0',
      '0.00',
      '',
      '',
      'ubi0:rootfs    262144    131072     131072  50% /',
      ''
    ].join('\n@@@\n')
    const ubi = parseSample(busybox, null, T0)
    expect(ubi.metrics.diskPercent).toBe(50)
    expect(ubi.metrics.diskUsedGb).toBeDefined()

    const wrapped = [
      'cpu  1 1 1 1 1 0 0 0 0 0',
      '0.00',
      '',
      '',
      '/dev/mapper/vg-root\n               20480000  10240000  10240000  50% /',
      ''
    ].join('\n@@@\n')
    const lvm = parseSample(wrapped, null, T0)
    expect(lvm.metrics.diskPercent).toBe(50)
    expect(lvm.metrics.diskTotalGb).toBe(19.5)
    expect(lvm.metrics.diskUsedGb).toBe(9.8)
  })

  it('METRICS_STREAM_COMMAND 对小数周期取整兼容 BusyBox sleep', () => {
    expect(METRICS_STREAM_COMMAND(2.7)).toContain('sleep 3')
    expect(METRICS_STREAM_COMMAND(1.2)).toContain('sleep 1')
    expect(METRICS_STREAM_COMMAND(0.3)).toContain('sleep 1')
    expect(METRICS_STREAM_COMMAND(61.9)).toContain('sleep 60')
    expect(METRICS_STREAM_COMMAND(Number.NaN)).toContain('sleep 3')
  })

  it('首帧缺少 /proc/stat 时仍建立网络/内存基线，且后续恢复 /proc/stat 时不与 0 做伪差分', () => {
    const noCpu1 = FRAME1.replace(/^cpu .*$/m, '')
    const noCpu2 = FRAME2.replace(/^cpu .*$/m, '')
    const f1 = parseSample(noCpu1, null, T0)
    expect(f1.snapshot).not.toBeNull()
    expect(f1.snapshot?.cpuSeen).toBe(false)
    expect(f1.metrics.memPercent).toBe(25)
    expect(f1.metrics.cpuPercent).toBeUndefined()

    const f2 = parseSample(noCpu2, f1.snapshot, T0 + 2000)
    expect(f2.snapshot).not.toBeNull()
    expect(f2.metrics.netRxKbps).toBe(48.8)
    expect(f2.metrics.cpuPercent).toBeUndefined()

    // 第 3 帧首次出现 /proc/stat：因上一帧 cpuSeen=false 不应算出虚假 CPU 占比；第 4 帧起正常差分
    const f3 = parseSample(FRAME1, f2.snapshot, T0 + 4000)
    expect(f3.snapshot?.cpuSeen).toBe(true)
    expect(f3.metrics.cpuPercent).toBeUndefined()

    const f4 = parseSample(FRAME2, f3.snapshot, T0 + 6000)
    expect(f4.metrics.cpuPercent).toBe(54.5)
  })
})

describe('网卡差分与推流分帧', () => {
  it('多网卡合计排除 lo，保留低速小数并独立处理计数器回绕', () => {
    const first = parseSample(FRAME1, null, T0)
    expect(first.snapshot?.netTx).toBe(88154321)
    expect(first.metrics.netRxBps).toBeUndefined()
    const changed = FRAME2.replace('1000000 ', '1000003 ').replace('500000 ', '500009 ')
    const second = parseSample(changed, first.snapshot, T0 + 2000)
    expect(second.metrics).toMatchObject({
      netRxBps: 50001.5,
      netTxBps: 50004.5,
      netRxKbps: 48.8,
      netTxKbps: 48.8
    })
    const reset = parseSample(FRAME1, second.snapshot, T0 + 3000)
    expect(reset.metrics).toMatchObject({ netRxBps: 0, netTxBps: 0, netRxKbps: 0, netTxKbps: 0 })
    const slow = parseSample(FRAME1.replace('500000 ', '500001 '), reset.snapshot, T0 + 5000)
    expect(slow.metrics).toMatchObject({ netRxBps: 0, netTxBps: 0.5, netTxKbps: 0 })
  })

  it('跨包拆分正文和结束符，保留半帧并限制缓冲', () => {
    const a = splitMetricsFrames('', 'fir')
    expect(a.frames).toEqual([])
    const b = splitMetricsFrames(a.buffer, 'st===FRA')
    expect(b.frames).toEqual([])
    const c = splitMetricsFrames(b.buffer, 'ME===second===FRAME===thi')
    expect(c).toEqual({ frames: ['first', 'second'], buffer: 'thi', overflow: false })
    expect(splitMetricsFrames(c.buffer, 'x'.repeat(65536))).toEqual({
      frames: [], buffer: '', overflow: true
    })
  })
})

class TestChannel extends EventEmitter {
  stderr = new EventEmitter()
  signal = vi.fn()
  close = vi.fn(() => this.emit('close'))
  destroy = vi.fn()
  send(data: string): void {
    this.emit('data', Buffer.from(data))
  }
}

describe('MetricsSampler', () => {
  const channels: TestChannel[] = []
  const exec = vi.fn((_command: string, ready: (err: null, ch: TestChannel) => void) => {
    const channel = new TestChannel()
    channels.push(channel)
    ready(null, channel)
  })
  const event = vi.fn()
  let sampler: MetricsSampler

  beforeEach(() => {
    vi.useFakeTimers()
    channels.length = 0
    exec.mockClear()
    event.mockClear()
    vi.mocked(sessionManager.getClient).mockReturnValue({ exec } as unknown as Client)
    vi.mocked(sessionManager.statusOf).mockReturnValue('connected')
    sampler = new MetricsSampler()
    sampler.setEventHandler(event)
  })

  afterEach(() => {
    for (const id of sampler.states()) sampler.stop(id)
    vi.useRealTimers()
  })

  it('多帧合包只开一个通道，按远端时间计算速率', async () => {
    sampler.start('a')
    expect(exec.mock.calls[0][0]).toContain('sleep 3')
    channels[0].send(FRAME1 + '@@@10 0===FRA')
    channels[0].send('ME===' + FRAME2 + '@@@12 0===FRAME===')
    expect(event).toHaveBeenCalledTimes(2)
    expect(event.mock.calls[1][0].sample.netRxBps).toBe(50000)
    await vi.advanceTimersByTimeAsync(3000)
    expect(exec).toHaveBeenCalledTimes(1)
    sampler.onSessionClosed('a')
    expect(channels[0].close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('非零退出立刻回退，轮询成功后挂起会取消在途命令', async () => {
    sampler.start('a')
    channels[0].emit('exit', 127)
    expect(exec.mock.calls[1][0]).toBe(METRICS_SAMPLE_COMMAND)
    channels[1].send(FRAME1)
    channels[1].emit('close', 0)
    await vi.advanceTimersByTimeAsync(3000)
    expect(event.mock.calls[0][0].sample.memPercent).toBe(25)
    expect(exec).toHaveBeenCalledTimes(3)
    sampler.setSuspended(true)
    expect(channels[2].close).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(60000)
    expect(exec).toHaveBeenCalledTimes(3)
    expect(event).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('首帧超时后连续三次轮询失败才告警', async () => {
    sampler.start('a')
    channels[0].send('partial')
    await vi.advanceTimersByTimeAsync(5000)
    expect(channels[0].close).toHaveBeenCalledOnce()
    for (const i of [1, 2, 3]) {
      expect(event).not.toHaveBeenCalled()
      channels[i].emit('close', 1)
      await vi.advanceTimersByTimeAsync(3000)
    }
    expect(event).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'a', running: false, error: expect.any(String)
    })
    expect(sampler.states()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('隐藏关闭通道且无告警，恢复保留周期并重建基线', async () => {
    sampler.start('a', 2000)
    channels[0].send(FRAME1 + '===FRAME===partial')
    sampler.setSuspended(true)
    expect(channels[0].close).toHaveBeenCalledOnce()
    expect(sampler.states()).toEqual(['a'])
    channels[0].send(FRAME2 + '===FRAME===')
    await vi.advanceTimersByTimeAsync(60000)
    expect(event).toHaveBeenCalledTimes(1)
    expect(exec).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    sampler.setSuspended(false)
    sampler.setSuspended(false)
    expect(exec).toHaveBeenCalledTimes(2)
    expect(exec.mock.calls[1][0]).toContain('sleep 2')
    channels[0].emit('error', new Error('late'))
    channels[1].send(FRAME2 + '===FRAME===')
    expect(event).toHaveBeenCalledTimes(2)
    const resumed = event.mock.calls[1][0].sample
    expect(resumed.memPercent).toBe(50)
    expect(resumed.cpuPercent).toBeUndefined()
    expect(resumed.netRxBps).toBeUndefined()
    expect(resumed.netTxBps).toBeUndefined()
    expect(resumed.netRxKbps).toBeUndefined()
  })

  it('连接等待可取消，迟到的旧通道立即关闭且不能影响新通道', async () => {
    vi.mocked(sessionManager.statusOf).mockReturnValueOnce('connecting')
    sampler.start('a')
    sampler.setSuspended(true)
    await vi.advanceTimersByTimeAsync(10000)
    expect(exec).not.toHaveBeenCalled()

    exec.mockImplementationOnce(() => {})
    sampler.setSuspended(false)
    const lateReady = exec.mock.calls[0][1]
    sampler.setSuspended(true)
    sampler.setSuspended(false)
    const late = new TestChannel()
    lateReady(null, late)
    expect(late.close).toHaveBeenCalledOnce()
    expect(exec).toHaveBeenCalledTimes(2)
    expect(channels[0].close).not.toHaveBeenCalled()
    expect(event).not.toHaveBeenCalled()
  })

  it('挂起期间新增目标不开通道，恢复清理已断开会话', async () => {
    sampler.setSuspended(true)
    sampler.start('a')
    vi.mocked(sessionManager.statusOf).mockReturnValue(undefined)
    sampler.setSuspended(false)
    expect(sampler.states()).toEqual([])
    expect(exec).not.toHaveBeenCalled()
    expect(event.mock.calls[0][0].error).toBeUndefined()
  })

  it('关闭通道时发送 TERM 信号并调用 close + destroy，避免远端 sleep 残留', () => {
    sampler.start('a')
    sampler.setSuspended(true)
    expect(channels[0].signal).toHaveBeenCalledWith('TERM')
    expect(channels[0].close).toHaveBeenCalledOnce()
    expect(channels[0].destroy).toHaveBeenCalledOnce()
  })

  it('挂起后在 connecting 状态恢复监控时继续等待建连而非直接停止', async () => {
    vi.mocked(sessionManager.statusOf).mockReturnValue('connecting')
    vi.mocked(sessionManager.getClient).mockReturnValue(undefined)
    sampler.setSuspended(true)
    sampler.start('a')

    sampler.setSuspended(false)
    expect(sampler.states()).toEqual(['a'])
    expect(event).not.toHaveBeenCalled()

    vi.mocked(sessionManager.statusOf).mockReturnValue('connected')
    vi.mocked(sessionManager.getClient).mockReturnValue({ exec } as unknown as Client)
    await vi.advanceTimersByTimeAsync(250)
    expect(exec).toHaveBeenCalledTimes(1)
  })
})
