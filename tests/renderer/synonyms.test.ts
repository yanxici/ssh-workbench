import { describe, it, expect } from 'vitest'
import type { Command } from '@shared/types'
import { searchCommands, synonymsOf } from '@/lib/commandSearch'

type SearchArgs = Parameters<typeof searchCommands>[0]

const NOW = 1_700_000_000_000
const mk = (id: string, name: string, command: string, group = '系统信息'): Command => ({
  id,
  name,
  command,
  group,
  description: '',
  icon: 'Terminal',
  confirmRequired: false,
  variables: [],
  sortOrder: 0,
  useCount: 0,
  createdAt: NOW,
  updatedAt: NOW
})

const COMMANDS: Command[] = [
  mk('1', '磁盘占用', 'df -h', '进程与资源'),
  mk('2', '磁盘写入测试', 'dd if=/dev/zero of={path} bs=1M count=10', '进程与资源'),
  mk('3', 'CPU 温度', 'for z in /sys/class/thermal/*/temp; do echo $z; cat $z; done', '嵌入式专项'),
  mk('4', 'GPIO 状态', 'cat /sys/kernel/debug/gpio 2>/dev/null || echo "debugfs 未挂载"', '嵌入式专项'),
  mk('5', '内存占用', 'free -m', '进程与资源'),
  mk('6', '端口监听列表', 'netstat -tunlp 2>/dev/null || ss -tunlp', '网络诊断'),
  mk('7', '系统负载', 'cat /proc/loadavg', '进程与资源'),
  mk('8', '固件版本探测', 'cat /etc/version /etc/fw_version', '设备维护'),
  // 「短别名子序列噪声」的真实样本：旧实现下敲 disk 会被它们污染
  mk('9', '错误关键字汇总', 'dmesg | grep -iE "error|fail|oops|panic|segfault" | tail -n 50', '日志排查'),
  mk('10', '查看 IP 地址', 'ip addr 2>/dev/null || ifconfig', '网络诊断'),
  mk('11', '重启网络服务', 'systemctl restart networking 2>/dev/null || /etc/init.d/networking restart', '系统信息'),
  mk('12', '磁盘分区表', 'parted -l 2>/dev/null || fdisk -l', '进程与资源')
]

const search = (q: string, extra: Partial<SearchArgs> = {}) =>
  searchCommands({ commands: COMMANDS, query: q, scope: { kind: 'all' }, now: NOW, ...extra })
const names = (q: string, extra: Partial<SearchArgs> = {}) => search(q, extra).map((r) => r.command.name)

describe('synonymsOf', () => {
  it('expands bilingual aliases', () => {
    expect(synonymsOf('disk')).toContain('磁盘')
    expect(synonymsOf('disk')).toContain('df')
    expect(synonymsOf('磁盘')).toContain('disk')
    expect(synonymsOf('mem')).toContain('内存')
  })

  it('skips trivial / unknown queries', () => {
    expect(synonymsOf('a')).toEqual([])
    expect(synonymsOf('  ')).toEqual([])
    expect(synonymsOf('zzzz')).toEqual([])
  })

  it('excludes the original word and dedupes', () => {
    const disk = synonymsOf('disk')
    expect(disk).not.toContain('disk')
    expect(new Set(disk).size).toBe(disk.length)
  })
})

describe('searchCommands with synonyms', () => {
  it('direct hits and alias fallback', () => {
    expect(names('df')).toContain('磁盘占用')
    expect(names('disk')).toContain('磁盘占用')
    expect(names('disk')).toContain('磁盘写入测试')
    expect(names('磁盘').length).toBeGreaterThanOrEqual(2)
    expect(names('mem')).toContain('内存占用')
    expect(names('温度')).toContain('CPU 温度')
  })

  it('aliases do not pollute unrelated commands', () => {
    const disk = names('disk')
    expect(disk).not.toContain('端口监听列表')
    expect(disk).not.toContain('固件版本探测')
    // 别名只认子串：df / mount 若走子序列会把 dmesg...fail、ip addr...|| 捞进来
    expect(disk).not.toContain('错误关键字汇总')
    expect(disk).not.toContain('查看 IP 地址')
    expect(disk).not.toContain('重启网络服务')
    expect(disk.length).toBeLessThanOrEqual(6)
    expect(disk).toContain('磁盘分区表')
    // GPIO 命令原文能凑出 d…i…s…k，靠保底分过滤
    expect(disk).not.toContain('GPIO 状态')
  })

  it('marks alias hits with via, direct hits without', () => {
    const diskHit = search('disk').find((r) => r.command.name === '磁盘占用')
    expect(diskHit?.via).toBe('磁盘')
    const directHit = search('磁盘').find((r) => r.command.name === '磁盘占用')
    expect(directHit).toBeDefined()
    expect(directHit?.via).toBeUndefined()
  })

  it('direct hit ranks first', () => {
    expect(['磁盘占用', '磁盘写入测试']).toContain(names('磁盘')[0])
  })

  it('works together with scope', () => {
    const scoped = names('disk', { scope: { kind: 'group', group: '进程与资源' } })
    expect(scoped).toContain('磁盘占用')
    expect(scoped).toContain('磁盘写入测试')
  })

  it('stays under 5ms per search', () => {
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < 500; i++) search('disk')
    const perCall = Number(process.hrtime.bigint() - t0) / 1e6 / 500
    expect(perCall).toBeLessThan(5)
  })
})
