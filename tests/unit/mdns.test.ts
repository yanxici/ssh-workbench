import { describe, expect, it } from 'vitest'
import {
  buildDnsQuery,
  parseDnsMessage,
  readName,
  resolveServices
} from '../../src/main/util/mdns'

const u16 = (val: number): Buffer => {
  const buf = Buffer.alloc(2)
  buf.writeUInt16BE(val)
  return buf
}

const u32 = (val: number): Buffer => {
  const buf = Buffer.alloc(4)
  buf.writeUInt32BE(val)
  return buf
}

function encodeName(name: string): Buffer {
  const labels = name.split('.').filter(Boolean)
  const parts = labels.map((label) => {
    const raw = Buffer.from(label, 'utf8')
    return Buffer.concat([Buffer.from([raw.length]), raw])
  })
  return Buffer.concat([...parts, Buffer.from([0])])
}

function record(nameBuf: Buffer, type: number, ttl: number, rdata: Buffer): Buffer {
  return Buffer.concat([nameBuf, u16(type), u16(1), u32(ttl), u16(rdata.length), rdata])
}

function buildSampleResponsePacket(): Buffer {
  const name1 = encodeName('_services._dns-sd._udp.local')
  const name2 = encodeName('_http._tcp.local')
  const name3 = encodeName('Office Printer._http._tcp.local')
  const name4 = encodeName('printer.local')

  const headerLen = 12
  const rec1 = record(name1, 12, 4500, name2)
  const rec2 = record(name2, 12, 4500, name3)
  const o3 = headerLen + rec1.length + rec2.length
  const srvRdata = Buffer.concat([u16(0), u16(0), u16(80), name4])
  const rec3 = record(name3, 33, 120, srvRdata)
  const srvTargetOffset = o3 + name3.length + 10 + 6
  const pointerName = Buffer.from([0xc0 | (srvTargetOffset >> 8), srvTargetOffset & 0xff])
  const rec4 = Buffer.concat([
    pointerName,
    u16(1),
    u16(1),
    u32(120),
    u16(4),
    Buffer.from([192, 168, 1, 50])
  ])

  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x8400, 2)
  header.writeUInt16BE(2, 6)
  header.writeUInt16BE(2, 10)
  return Buffer.concat([header, rec1, rec2, rec3, rec4])
}

describe('mdns', () => {
  it('报文解析（含压缩指针）与服务聚合', () => {
    const parsed = parseDnsMessage(buildSampleResponsePacket())
    expect(parsed.answers).toHaveLength(2)
    expect(parsed.additionals).toHaveLength(2)
    expect(parsed.answers[0].ptr).toBe('_http._tcp.local')
    expect(parsed.answers[1].ptr).toBe('Office Printer._http._tcp.local')
    expect(parsed.additionals[0].srv?.port).toBe(80)
    expect(parsed.additionals[0].srv?.target).toBe('printer.local')
    expect(parsed.additionals[1].name).toBe('printer.local')
    expect(parsed.additionals[1].a).toBe('192.168.1.50')

    const services = resolveServices([...parsed.answers, ...parsed.additionals])
    expect(services).toHaveLength(1)
    expect(services[0]).toMatchObject({
      type: '_http._tcp.local',
      name: 'Office Printer',
      port: 80,
      address: '192.168.1.50'
    })
  })

  it('查询构建与解析往返一致', () => {
    const query = buildDnsQuery('_ssh._tcp.local', 12)
    const parsed = parseDnsMessage(query)
    expect(parsed.questions).toHaveLength(1)
    expect(parsed.questions[0].name).toBe('_ssh._tcp.local')
    expect(parsed.questions[0].type).toBe(12)
    expect(parsed.id).toBe(0)
  })

  it('恶意/畸形报文防护：过短、自指压缩指针、标签越界与截断记录', () => {
    expect(() => parseDnsMessage(Buffer.from([0, 1, 2]))).toThrow()
    expect(() => readName(Buffer.from([0xc0, 0x00]), 0)).toThrow()
    expect(() => readName(Buffer.from([0x0a, 1, 2]), 0)).toThrow()

    const bad = Buffer.alloc(12)
    bad.writeUInt16BE(5, 6)
    expect(() => parseDnsMessage(bad)).toThrow()
  })
})
