import { describe, it, expect, beforeEach } from 'vitest'
import * as bus from '@/lib/sessionDataBus'

beforeEach(() => {
  bus.resetSessionDataBus()
  bus.setSessionDataSink(null)
})

describe('sessionDataBus', () => {
  it('buffers before ready and drains FIFO after ready', () => {
    const got: [string, string, boolean][] = []
    bus.pushSessionData('s1', { data: 'a' })
    bus.pushSessionData('s1', { data: 'b' })
    bus.setSessionDataSink((id, frame) => got.push([id, frame.data, 'raw' in frame]))
    expect(got.length).toBe(0)
    expect(bus.sessionDataPendingBytes('s1')).toBeGreaterThan(0)
    bus.markSessionReady('s1')
    expect(got).toEqual([
      ['s1', 'a', false],
      ['s1', 'b', false]
    ])
    expect(bus.sessionDataPendingBytes('s1')).toBe(0)
  })

  it('passes through once ready and frames carry no raw', () => {
    const got: bus.SessionDataFrame[] = []
    bus.setSessionDataSink((_id, frame) => got.push(frame))
    bus.markSessionReady('s2')
    bus.pushSessionData('s2', { data: 'plain' })
    bus.pushSessionData('s2', { data: 'binary-freed' })
    expect(got.length).toBe(2)
    expect(bus.sessionDataPendingBytes('s2')).toBe(0)
    expect('raw' in got[1]).toBe(false)
    expect(got[1].data).toBe('binary-freed')
  })

  it('caps backlog at 256KB evicting oldest chunks', () => {
    const chunk = 'x'.repeat(64 * 1024)
    for (let i = 0; i < 5; i++) bus.pushSessionData('s3', { data: chunk })
    expect(bus.sessionDataPendingBytes('s3')).toBeLessThanOrEqual(bus.SESSION_DATA_MAX_BYTES)
    const got: string[] = []
    bus.setSessionDataSink((_id, frame) => got.push(frame.data))
    bus.markSessionReady('s3')
    expect(got.length).toBeGreaterThanOrEqual(1)
    // 256KB / 128KB(=64K 字符×2B)
    expect(got.length).toBe(2)
  })

  it('forget clears backlog and ready state, no replay', () => {
    const got: string[] = []
    bus.setSessionDataSink((_id, frame) => got.push(frame.data))
    bus.pushSessionData('s4', { data: 'stale' })
    bus.forgetSessionData('s4')
    expect(bus.sessionDataPendingBytes('s4')).toBe(0)
    expect(bus.isSessionDataReady('s4')).toBe(false)
    bus.markSessionReady('s4')
    expect(got).toEqual([])
  })

  it('drains ready sessions when sink registers late', () => {
    const got: string[] = []
    bus.pushSessionData('s5', { data: 'early' })
    bus.markSessionReady('s5')
    expect(bus.sessionDataPendingBytes('s5')).toBeGreaterThan(0)
    bus.setSessionDataSink((_id, frame) => got.push(frame.data))
    expect(got).toEqual(['early'])
  })

  it('reset clears all sessions', () => {
    bus.pushSessionData('s6', { data: 'x' })
    bus.resetSessionDataBus()
    expect(bus.sessionDataPendingBytes('s6')).toBe(0)
  })
})
