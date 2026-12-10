import { describe, expect, it } from 'vitest'
import {
  cidrFromAddress,
  expandCidrHosts,
  intToIp,
  ipToInt,
  maskToPrefix,
  parseCidr
} from '../../src/main/util/cidr'
import { parseArpTable } from '../../src/main/util/arp'
import { guessVendor } from '@shared/arpVendor'

describe('cidr / arp / arpVendor', () => {
  it('IP 与掩码换算，拒绝非法 IP 与非连续掩码', () => {
    expect(intToIp(ipToInt('192.168.1.37'))).toBe('192.168.1.37')
    expect(intToIp(ipToInt('255.255.255.255'))).toBe('255.255.255.255')
    expect(() => ipToInt('999.1.1.1')).toThrow()

    expect(maskToPrefix('255.255.255.0')).toBe(24)
    expect(maskToPrefix('255.255.0.0')).toBe(16)
    expect(maskToPrefix('255.255.240.0')).toBe(20)
    expect(maskToPrefix('0.0.0.0')).toBe(0)
    expect(maskToPrefix('255.255.255.255')).toBe(32)
    expect(() => maskToPrefix('255.0.255.0')).toThrow(/不连续/)
    expect(() => cidrFromAddress('10.1.2.3', '255.0.255.0')).toThrow()

    expect(cidrFromAddress('192.168.1.37', '255.255.255.0')).toBe('192.168.1.0/24')
    expect(cidrFromAddress('172.16.33.7', '255.255.240.0')).toBe('172.16.32.0/20')
  })

  it('CIDR 展开：/24、/30、/31、/32、非对齐网段与非法/超大网段拒绝', () => {
    const hosts24 = expandCidrHosts('192.168.1.0/24')
    expect(hosts24).toHaveLength(254)
    expect(hosts24[0]).toBe('192.168.1.1')
    expect(hosts24[253]).toBe('192.168.1.254')
    expect(hosts24).not.toContain('192.168.1.0')
    expect(hosts24).not.toContain('192.168.1.255')

    expect(expandCidrHosts('10.0.0.4/30')).toEqual(['10.0.0.5', '10.0.0.6'])
    expect(parseCidr('192.168.1.77/24').network).toBe(ipToInt('192.168.1.0'))
    expect(() => expandCidrHosts('10.0.0.0/8')).toThrow()
    expect(() => expandCidrHosts('192.168.1.0')).toThrow()

    expect(expandCidrHosts('192.168.1.1/32')).toEqual(['192.168.1.1'])
    expect(expandCidrHosts('10.0.0.4/31')).toEqual(['10.0.0.4', '10.0.0.5'])
  })

  it('ARP 表解析覆盖 Windows / Linux arp -an / ip neigh 与空/垃圾输入', () => {
    const windows = [
      '接口: 192.168.1.5 --- 0x8',
      '  Internet 地址         物理地址              类型',
      '  192.168.1.1           b8-27-eb-11-22-33     动态',
      '  192.168.1.255         ff-ff-ff-ff-ff-ff     静态',
      '  224.0.0.22            01-00-5e-00-00-16     静态'
    ].join('\r\n')
    const table1 = parseArpTable(windows)
    expect(table1['192.168.1.1']).toBe('b8:27:eb:11:22:33')
    expect(table1['192.168.1.255']).toBeUndefined()
    expect(table1['224.0.0.22']).toBeUndefined()

    const linux = [
      '? (192.168.10.1) at 00:0c:29:aa:bb:cc [ether] on eth0',
      '? (192.168.10.20) at dc:a6:32:01:02:03 [ether] on eth0'
    ].join('\n')
    const table2 = parseArpTable(linux)
    expect(table2['192.168.10.1']).toBe('00:0c:29:aa:bb:cc')
    expect(Object.keys(table2)).toHaveLength(2)

    const iproute =
      '192.168.1.50 dev eth0 lladdr 7c:df:a1:12:34:56 REACHABLE\n192.168.1.60 dev eth0 lladdr D8-A0-1D-AA-BB-CC STALE'
    const table3 = parseArpTable(iproute)
    expect(table3['192.168.1.50']).toBe('7c:df:a1:12:34:56')
    expect(table3['192.168.1.60']).toBe('d8:a0:1d:aa:bb:cc')

    expect(Object.keys(parseArpTable(''))).toHaveLength(0)
    expect(Object.keys(parseArpTable('hello world\n???\n12345'))).toHaveLength(0)
  })

  it('MAC 厂商 OUI 识别', () => {
    expect(guessVendor('b8:27:eb:11:22:33')).toBe('树莓派')
    expect(guessVendor('7c:df:a1:12:34:56')).toBe('乐鑫 ESP32')
    expect(guessVendor('aa:bb:cc:dd:ee:ff')).toBeUndefined()
  })
})
