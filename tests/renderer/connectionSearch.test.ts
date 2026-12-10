import { describe, it, expect, vi } from 'vitest'
import type { Connection, SerialConfig } from '@shared/types'
import { groupConnections, scoreConnection } from '@/stores/connection/search'

// search → groupPrefs → settingsStore 会拉起 IPC 链路；纯函数测试只需极简桩
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: {} }), setState: () => {} }
}))
vi.mock('@/stores/toastStore', () => ({
  useToastStore: { getState: () => ({ push: () => {} }) }
}))
vi.mock('@/lib/ipc', () => ({ call: async () => null }))

function makeConn(overrides: Partial<Connection> & { id: string; name: string }): Connection {
  return {
    host: '10.42.42.200',
    port: 22,
    username: 'root',
    authType: 'password',
    group: 'XCMD',
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  } as Connection
}

const serial = (p: string) => ({ path: p, baudRate: 115200 }) as SerialConfig

const conns: Connection[] = [
  makeConn({ id: 'c1022', name: '讯飞-测试-充电桩-C1022', port: 41022 }),
  makeConn({ id: 'r1506', name: '讯飞-测试-3399机器人-R1506', port: 31506 }),
  makeConn({ id: 'c1506', name: '讯飞-测试-充电桩-C1506', port: 41506 }),
  makeConn({ id: 'c3001', name: '讯飞-测试-充电桩-C3001', port: 43001 }),
  makeConn({ id: 'noise1', name: 'Robot-10-v2-2', port: 2222 }),
  makeConn({ id: 'noise2', name: '普通节点', port: 2200, username: 'r_o_o_t' }),
  makeConn({ id: 'r223', name: '机器人-R223', host: '192.168.1.50', port: 22, tags: ['盘点空间'] }),
  makeConn({ id: 'ser1', name: '调试板串口', kind: 'serial', host: '', port: 0, username: '', serial: serial('COM3') }),
  makeConn({ id: 'ser2', name: 'Linux串口', kind: 'serial', host: '', port: 0, username: '', serial: serial('/dev/ttyUSB0') })
]

const idsOf = (kw: string) =>
  groupConnections(conns, kw)
    .flatMap((g) => g.items)
    .map((c) => c.id)

describe('connection search precision', () => {
  it('1022 does not subsequence-match NAT IP or Robot-10-v2-2', () => {
    expect(idsOf('1022')).toEqual(['c1022'])
  })

  it('1506 hits both R1506 and C1506', () => {
    const ids = idsOf('1506')
    expect(ids.length).toBe(2)
    expect(ids).toContain('r1506')
    expect(ids).toContain('c1506')
  })

  it('matches port and host:port', () => {
    expect(idsOf('41506')).toEqual(['c1506'])
    expect(idsOf('10.42.42.200:41506')).toEqual(['c1506'])
  })

  it('matches serial paths', () => {
    expect(idsOf('COM3')).toEqual(['ser1'])
    expect(idsOf('ttyUSB0')).toEqual(['ser2'])
  })

  it('keeps fuzzy for letters / chinese', () => {
    expect(idsOf('r223')).toContain('r223')
    expect(idsOf('盘空')).toContain('r223')
  })

  it('root does not cross-char match r_o_o_t', () => {
    const ids = idsOf('root')
    expect(ids).not.toContain('noise2')
    expect(ids).toContain('c1022')
  })

  it('name hit scores above port-only hit', () => {
    expect(scoreConnection(conns[0], '1022')).toBeGreaterThan(
      scoreConnection(makeConn({ id: 'p', name: '其他', port: 41022 }), '1022')
    )
  })
})
