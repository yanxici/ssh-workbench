import { describe, expect, it } from 'vitest'
import type { Command } from '@shared/types'
import {
  matchPinyinInitials,
  matchesPinyinOrSubstr,
  matchesQueryTerms,
  pinyinInitial,
  pinyinInitials
} from '@/lib/pinyin'
import {
  buildSessionContext,
  matchesCommandContext,
  prioritizeGroupsByContext
} from '@/lib/commandContext'
import { searchCommands } from '@/lib/commandSearch'
import { groupCommands } from '@/stores/commandStore'

const now = 1_800_000_000_000
let seq = 0

function makeCmd(over: Partial<Command>): Command {
  return {
    id: over.id ?? `c-${++seq}`,
    name: 'cmd',
    command: 'echo ok',
    group: '默认',
    confirmRequired: false,
    variables: [],
    sortOrder: ++seq,
    useCount: 0,
    createdAt: now,
    updatedAt: now,
    ...over
  }
}

describe('拼音首字母匹配（pinyin.ts）', () => {
  it('准确映射常用运维汉字、生僻词与中英混排，并返回原文高亮下标', () => {
    expect(pinyinInitials('机器人日志')).toBe('jqrrz')
    expect(pinyinInitials('充电桩登录')).toBe('cdzdl')
    expect(pinyinInitials('关闭巡检')).toBe('gbxj')
    expect(pinyinInitials('vkey替换命令')).toBe('vkeythml')
    expect(pinyinInitials('远程升级MCU')).toBe('ycsjmcu')
    expect(pinyinInitial('洮')).toBe('t')
    expect(pinyinInitial('帧')).toBe('z')

    const m = matchPinyinInitials('重启系统', 'cqxt')
    expect(m).not.toBeNull()
    expect(m?.indices).toEqual([0, 1, 2, 3])
    expect(matchPinyinInitials('查看端口监听', 'ckdk')?.indices).toEqual([0, 1, 2, 3])
  })

  it('支持常见运维多音字与多词 AND 匹配，且不误伤无关文本', () => {
    expect(matchPinyinInitials('重启系统', 'cqxt')).not.toBeNull()
    expect(matchPinyinInitials('重启系统', 'zqxt')).not.toBeNull()
    expect(matchPinyinInitials('长岭33场', 'cl33')).not.toBeNull()
    expect(matchPinyinInitials('长岭33场', 'zl33')).not.toBeNull()
    expect(matchPinyinInitials('机器人日志', 'cqxt')).toBeNull()

    expect(matchesPinyinOrSubstr('Nginx-Prod', 'prod')).toBe(true)
    expect(matchesPinyinOrSubstr('机器日志', '机器')).toBe(true)
    expect(matchesQueryTerms(['机器人日志', 'journalctl -u robot'], 'jqr robot')).toBe(true)
    // 反例：多词 AND 任一词不命中必须返回 false
    expect(matchesQueryTerms(['机器人日志', 'journalctl -u robot'], 'jqr nginx')).toBe(false)
  })
})

describe('命令中心 / 命令墙拼音多词检索（commandSearch.ts）', () => {
  const list: Command[] = [
    makeCmd({ id: 'reboot', name: '重启系统', command: 'systemctl reboot', group: '系统' }),
    makeCmd({ id: 'ports', name: '查看端口', command: 'ss -tulpn', group: '网络' }),
    makeCmd({
      id: 'robot-log',
      name: '机器人日志',
      command: 'journalctl -u robot -n 100',
      group: '机器人',
      contextMatch: 'robot, nano'
    }),
    makeCmd({ id: 'disk', name: '查看磁盘占用', command: 'df -h', group: '系统' })
  ]

  it('支持拼音首字母检索与多词 AND 检索', () => {
    const reboot = searchCommands({ commands: list, query: 'cqxt', scope: { kind: 'all' }, now })
    expect(reboot.map((r) => r.command.id)).toEqual(['reboot'])
    expect(reboot[0].nameIndices).toEqual([0, 1, 2, 3])

    const ports = searchCommands({ commands: list, query: 'ckdk', scope: { kind: 'all' }, now })
    expect(ports.map((r) => r.command.id)).toEqual(['ports'])

    // 跨字段多词 AND：拼音命中名称 + ASCII 命中命令文本
    const andHit = searchCommands({
      commands: list,
      query: 'jqr robot',
      scope: { kind: 'all' },
      now
    })
    expect(andHit.map((r) => r.command.id)).toEqual(['robot-log'])
    expect(andHit[0].nameIndices).toEqual([0, 1, 2])
    expect(andHit[0].cmdIndices.length).toBe(5)

    // 反例：多词 AND 中第二个词不命中，不得返回任何结果
    const andMiss = searchCommands({
      commands: list,
      query: 'jqr nginx',
      scope: { kind: 'all' },
      now
    })
    expect(andMiss).toHaveLength(0)
  })
})

describe('会话上下文自动置顶与匹配徽章（contextMatch）', () => {
  it('按 SSH / 串口 / 主机名 / 分组 / 标签准确判定 contextMatch', () => {
    const sshCtx = buildSessionContext(
      { kind: 'ssh', connectionName: '边缘节点-NANO-02', host: '10.0.0.8', target: 'root@10.0.0.8' },
      { group: '生产机房', tags: ['arm64'] }
    )
    const serialCtx = buildSessionContext({
      kind: 'serial',
      connectionName: 'U-Boot Console',
      target: 'COM3 · 115200 8N1'
    })

    expect(matchesCommandContext({ contextMatch: 'serial, NANO' }, serialCtx)).toBe(true)
    expect(matchesCommandContext({ contextMatch: 'serial, NANO' }, sshCtx)).toBe(true)
    expect(matchesCommandContext({ contextMatch: '生产机房' }, sshCtx)).toBe(true)
    expect(matchesCommandContext({ contextMatch: 'arm64' }, sshCtx)).toBe(true)
    expect(matchesCommandContext({ contextMatch: 'ssh' }, sshCtx)).toBe(true)
    expect(matchesCommandContext({ contextMatch: 'ssh' }, serialCtx)).toBe(false)
    expect(matchesCommandContext({ contextMatch: 'uart' }, serialCtx)).toBe(true)
    expect(matchesCommandContext({ contextMatch: 'uart' }, sshCtx)).toBe(false)
    expect(matchesCommandContext({ contextMatch: 'db-cluster' }, sshCtx)).toBe(false)
    expect(matchesCommandContext({ contextMatch: '' }, sshCtx)).toBe(false)
    expect(matchesCommandContext({ contextMatch: 'ssh' }, null)).toBe(false)
  })

  it('无活跃会话时保持手动分组顺序；命中会话时自动将匹配分组与组内匹配命令置顶', () => {
    const list: Command[] = [
      makeCmd({ id: 'a1', name: '常规A', group: '分组A', sortOrder: 1 }),
      makeCmd({ id: 'b1', name: '普通B1', group: '分组B', sortOrder: 2 }),
      makeCmd({
        id: 'b2',
        name: '串口引导B2',
        group: '分组B',
        sortOrder: 3,
        contextMatch: 'serial, u-boot'
      }),
      makeCmd({
        id: 'c1',
        name: '网关诊断C1',
        group: '分组C',
        sortOrder: 4,
        contextMatch: 'gateway, 192.168.10'
      })
    ]

    // 无会话：严格维持手动分组顺序与组内 sortOrder
    const idle = groupCommands(list, '', [], ['分组A', '分组B', '分组C'], undefined, null)
    expect(idle.map((g) => g.group)).toEqual(['分组A', '分组B', '分组C'])
    expect(idle[1].items.map((c) => c.id)).toEqual(['b1', 'b2'])
    expect(idle.every((g) => !g.contextMatched)).toBe(true)

    // 切到串口会话：分组B 置顶、标记 contextMatched，且 b2 排在 b1 之前
    const serialCtx = buildSessionContext({ kind: 'serial', connectionName: 'COM4', target: 'COM4' })
    const onSerial = groupCommands(list, '', [], ['分组A', '分组B', '分组C'], undefined, serialCtx)
    expect(onSerial.map((g) => g.group)).toEqual(['分组B', '分组A', '分组C'])
    expect(onSerial[0].contextMatched).toBe(true)
    expect(onSerial[0].items.map((c) => c.id)).toEqual(['b2', 'b1'])
    expect(onSerial[1].contextMatched).toBe(false)

    // 切到匹配主机名/IP 的 SSH 会话：分组C 自动置顶，且 searchCommands 浏览模式也将 c1 排最前
    const sshCtx = buildSessionContext({
      kind: 'ssh',
      connectionName: 'Gateway-01',
      host: '192.168.10.1',
      target: 'root@192.168.10.1'
    })
    const onSsh = groupCommands(list, '', [], ['分组A', '分组B', '分组C'], 'ssh', sshCtx)
    expect(onSsh[0].group).toBe('分组C')
    expect(onSsh[0].contextMatched).toBe(true)

    const ranked = searchCommands({
      commands: list,
      query: '',
      scope: { kind: 'all' },
      sort: 'smart',
      env: 'ssh',
      sessionContext: sshCtx,
      now
    })
    expect(ranked[0].command.id).toBe('c1')
    expect(ranked[0].contextMatched).toBe(true)

    // prioritizeGroupsByContext 无命中时维持原顺序不变
    const untouched = prioritizeGroupsByContext(
      [
        { group: 'G1', items: [list[0]] },
        { group: 'G2', items: [list[1]] }
      ],
      (c) => c,
      sshCtx
    )
    expect(untouched.map((g) => g.group)).toEqual(['G1', 'G2'])
    expect(untouched.every((g) => !g.contextMatched)).toBe(true)
  })
})
