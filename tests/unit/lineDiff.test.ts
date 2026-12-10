import { describe, expect, it } from 'vitest'
import { lineDiff } from '../../src/main/native/index'
import { diffStats } from '../../src/main/util/lineDiff'

const render = (lines: ReturnType<typeof lineDiff>): string =>
  lines.map((line) => (line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ') + line.text).join('\n')

describe('lineDiff / diffStats', () => {
  it('基础场景：相同、插入、删除、修改', () => {
    const same = lineDiff('a\nb\nc', 'a\nb\nc')
    expect(same).toHaveLength(3)
    expect(same.every((line) => line.type === 'same')).toBe(true)

    const add = lineDiff('a\nc', 'a\nb\nc')
    expect(render(add)).toBe(' a\n+b\n c')
    expect(diffStats(add)).toEqual({ added: 1, removed: 0 })

    const del = lineDiff('a\nb\nc', 'a\nc')
    expect(render(del)).toBe(' a\n-b\n c')

    const mod = lineDiff('host=192.168.1.1\nport=22\n', 'host=192.168.1.99\nport=22\n')
    expect(render(mod)).toContain('-host=192.168.1.1')
    expect(render(mod)).toContain('+host=192.168.1.99')
    expect(diffStats(mod)).toEqual({ added: 1, removed: 1 })
  })

  it('前后缀裁剪、首尾修改与空文本边界', () => {
    const big = Array.from({ length: 200 }, (_, idx) => `line${idx}`)
    const bigChanged = [...big]
    bigChanged[100] = 'line100-changed'
    const diff = lineDiff(big.join('\n'), bigChanged.join('\n'))
    expect(diff).toHaveLength(201)
    expect(
      diff
        .filter((line) => line.type !== 'same')
        .map((line) => line.text)
        .sort()
        .join('|')
    ).toBe('line100|line100-changed')

    expect(render(lineDiff('x\na\nb', 'y\na\nb'))).toBe('-x\n+y\n a\n b')
    expect(render(lineDiff('a\nb\nx', 'a\nb\ny'))).toBe(' a\n b\n-x\n+y')
    expect(render(lineDiff('', 'a\nb')).startsWith('+a')).toBe(true)
    expect(render(lineDiff('a\nb', ''))).toContain('-a')
  })

  it('真实网络配置改动（IP 修改 + 网关新增）', () => {
    const oldConf = [
      'config interface lan',
      "\toption ifname 'eth0'",
      "\toption proto 'static'",
      "\toption ipaddr '192.168.1.10'",
      "\toption netmask '255.255.255.0'",
      ''
    ].join('\n')
    const newConf = [
      'config interface lan',
      "\toption ifname 'eth0'",
      "\toption proto 'static'",
      "\toption ipaddr '192.168.1.20'",
      "\toption netmask '255.255.255.0'",
      "\toption gateway '192.168.1.1'",
      ''
    ].join('\n')

    const diff = lineDiff(oldConf, newConf)
    expect(diffStats(diff)).toEqual({ added: 2, removed: 1 })
    const rendered = render(diff)
    expect(rendered).toContain("-\toption ipaddr '192.168.1.10'")
    expect(rendered).toContain("+\toption ipaddr '192.168.1.20'")
    expect(rendered).toContain("+\toption gateway '192.168.1.1'")
  })

  it('大文件退化路径（3000 行完全不同时快速返回且整段替换）', () => {
    const left = Array.from({ length: 3000 }, (_, idx) => `old-${idx}`).join('\n')
    const right = Array.from({ length: 3000 }, (_, idx) => `new-${idx}`).join('\n')
    const startedAt = Date.now()
    const diff = lineDiff(left, right)
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeLessThan(3000)
    expect(diffStats(diff)).toEqual({ added: 3000, removed: 3000 })
  })
})
