import { describe, expect, it } from 'vitest'
import { parseSample } from '../../src/main/util/parseProcSample'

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
})
