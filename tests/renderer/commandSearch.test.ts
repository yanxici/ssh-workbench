import { describe, it, expect } from 'vitest'
import type { Command } from '@shared/types'
import { fuzzyMatch } from '@/lib/fuzzy'
import { inScope, usageScore, searchCommands, buildScopes, sameScope } from '@/lib/commandSearch'
import type { ScopeEntry } from '@/lib/commandSearch'

function mustMatch(text: string, query: string) {
  const res = fuzzyMatch(text, query)
  expect(res).not.toBeNull()
  if (!res) throw new Error(`expected match for "${query}" in "${text}"`)
  return res
}

function mustScope(list: ScopeEntry[], label: string): ScopeEntry {
  const found = list.find((s) => s.label === label)
  expect(found).toBeDefined()
  if (!found) throw new Error(`scope "${label}" not found`)
  return found
}

const DAY = 86_400_000
const now = 1_800_000_000_000
let seq = 0
function cmd(over: Partial<Command>): Command {
  return {
    id: over.id ?? `id-${++seq}`,
    name: 'x',
    command: 'x',
    description: '',
    group: '默认',
    icon: 'Terminal',
    color: undefined,
    confirmRequired: false,
    variables: [],
    sortOrder: ++seq,
    useCount: 0,
    lastUsedAt: undefined,
    createdAt: now,
    updatedAt: now,
    ...over
  }
}

const commands: Command[] = [
  cmd({ id: 'c-git-status', name: 'git status', command: 'git status', group: 'git', useCount: 40, lastUsedAt: now - 1 * DAY }),
  cmd({ id: 'c-git-log', name: 'git log', command: 'git log --oneline -20', group: 'git', useCount: 2, lastUsedAt: now - 20 * DAY }),
  cmd({ id: 'c-disk', name: '查看磁盘占用', command: 'df -h', group: '系统', description: '磁盘使用率', useCount: 12, lastUsedAt: now - 3 * DAY }),
  cmd({ id: 'c-mem', name: '查看内存', command: 'free -m', group: '系统', useCount: 0 }),
  cmd({ id: 'c-tail', name: '跟踪日志', command: 'tail -f /var/log/syslog', group: '日志', useCount: 5, lastUsedAt: now - 100 * DAY }),
  cmd({ id: 'c-net', name: '重启网卡', command: 'systemctl restart networking', group: '网络', confirmRequired: true, useCount: 0 })
]

describe('fuzzyMatch', () => {
  it('matches substrings, subsequences and is case-insensitive', () => {
    expect(fuzzyMatch('随便什么', '')).not.toBeNull()
    expect(fuzzyMatch('git status', 'stat')).not.toBeNull()
    expect(fuzzyMatch('git status', 'gst')).not.toBeNull()
    expect(fuzzyMatch('git status', 'gss')).not.toBeNull()
    expect(fuzzyMatch('git status', 'GST')).not.toBeNull()
    expect(fuzzyMatch('查看磁盘占用', '磁盘')).not.toBeNull()
    expect(fuzzyMatch('git status', 'zzzq')).toBeNull()
  })

  it('scores substring above subsequence and head above middle', () => {
    expect(mustMatch('git status', 'git').score).toBeGreaterThan(mustMatch('git status', 'gst').score)
    expect(mustMatch('git status', 'git').score).toBeGreaterThan(mustMatch('git status', 'status').score)
  })

  it('reports highlight indices', () => {
    expect(mustMatch('git status', 'stat').indices).toEqual([4, 5, 6, 7])
    expect(mustMatch('git status', 'gst').indices).toEqual([0, 4, 5])
  })
})

describe('inScope', () => {
  it('filters by kind', () => {
    expect(commands.filter((c) => inScope(c, { kind: 'all' }, { now })).length).toBe(6)
    expect(commands.filter((c) => inScope(c, { kind: 'recent' }, { now })).map((c) => c.id))
      .toEqual(['c-git-status', 'c-git-log', 'c-disk'])
    expect(commands.filter((c) => inScope(c, { kind: 'frequent' }, { now })).map((c) => c.id))
      .toEqual(['c-git-status', 'c-git-log', 'c-disk', 'c-tail'])
    expect(
      commands
        .filter((c) => inScope(c, { kind: 'pinned' }, { pinnedIds: ['c-mem', 'c-net'], now }))
        .map((c) => c.id)
    ).toEqual(['c-mem', 'c-net'])
    expect(commands.filter((c) => inScope(c, { kind: 'group', group: 'git' }, { now })).map((c) => c.id))
      .toEqual(['c-git-status', 'c-git-log'])
  })
})

describe('usageScore', () => {
  it('weights count and recency', () => {
    expect(usageScore(commands[0], now)).toBeGreaterThan(usageScore(commands[1], now))
    expect(usageScore(cmd({ useCount: 0 }), now)).toBe(0)
    const fresh = usageScore(cmd({ useCount: 1, lastUsedAt: now }), now)
    const stale = usageScore(cmd({ useCount: 1, lastUsedAt: now - 60 * DAY }), now)
    expect(fresh).toBeGreaterThan(stale)
    expect(stale).toBeGreaterThanOrEqual(26)
    expect(stale).toBeLessThan(26.01)
  })
})

describe('searchCommands', () => {
  it('fuzzy-matches gst only to git status', () => {
    const gst = searchCommands({ commands, query: 'gst', scope: { kind: 'all' }, now })
    expect(gst.map((r) => r.command.id)).toEqual(['c-git-status'])
    expect(gst[0].command.id).toBe('c-git-status')
  })

  it('matches names, groups and descriptions', () => {
    const named = searchCommands({ commands, query: '磁盘', scope: { kind: 'all' }, now })
    expect(named.map((r) => r.command.id)).toEqual(['c-disk'])
    expect(named[0].nameIndices.length).toBe(2)

    const byGroup = searchCommands({ commands, query: 'git', scope: { kind: 'all' }, now })
    expect(byGroup.length).toBeGreaterThanOrEqual(2)

    const byDesc = searchCommands({ commands, query: '使用率', scope: { kind: 'all' }, now })
    expect(byDesc.map((r) => r.command.id)).toEqual(['c-disk'])
    expect(byDesc[0].hit).toBe('description')
  })

  it('browses and sorts with empty query', () => {
    const empty = searchCommands({ commands, query: '', scope: { kind: 'all' }, sort: 'smart', now })
    expect(empty.length).toBe(6)
    expect(empty[0].command.id).toBe('c-git-status')

    const pinnedFirst = searchCommands({
      commands,
      query: '',
      scope: { kind: 'all' },
      sort: 'smart',
      pinnedIds: ['c-mem'],
      now
    })
    expect(pinnedFirst[0].command.id).toBe('c-mem')

    const byRecent = searchCommands({ commands, query: '', scope: { kind: 'all' }, sort: 'recent', now })
    expect(byRecent.slice(0, 2).map((r) => r.command.id)).toEqual(['c-git-status', 'c-disk'])
    expect(byRecent.slice(-2).map((r) => r.command.id).sort()).toEqual(['c-mem', 'c-net'])

    const byFrequent = searchCommands({ commands, query: '', scope: { kind: 'all' }, sort: 'frequent', now })
    expect(byFrequent[0].command.id).toBe('c-git-status')

    const byName = searchCommands({ commands, query: '', scope: { kind: 'all' }, sort: 'name', now })
    expect(byName.map((r) => r.command.name).length).toBe(6)

    const scoped = searchCommands({ commands, query: '', scope: { kind: 'group', group: '系统' }, now })
    expect(scoped.length).toBe(2)
  })

  it('regression: old name.includes search found nothing for gst', () => {
    expect(commands.filter((c) => c.name.toLowerCase().includes('gst')).length).toBe(0)
    expect(searchCommands({ commands, query: 'gst', scope: { kind: 'all' }, now }).length).toBeGreaterThan(0)
  })
})

describe('env filtering', () => {
  const envCommands: Command[] = [
    cmd({ id: 'e-any', name: 'uname', command: 'uname -a', group: '系统' }),
    cmd({ id: 'e-both', name: 'dmesg', command: 'dmesg | tail', group: '系统', envs: ['ssh', 'serial'] }),
    cmd({ id: 'e-ssh', name: 'top', command: 'top -b -n 1', group: '系统', envs: ['ssh'] }),
    cmd({ id: 'e-serial', name: 'help', command: 'help', group: '串口', envs: ['serial'] })
  ]
  const ids = (list: { command: Command }[]) => list.map((r) => r.command.id).sort()

  it('filters search results by env', () => {
    expect(ids(searchCommands({ commands: envCommands, query: '', scope: { kind: 'all' }, now })))
      .toEqual(['e-any', 'e-both', 'e-serial', 'e-ssh'])
    expect(ids(searchCommands({ commands: envCommands, query: '', scope: { kind: 'all' }, now, env: 'serial' })))
      .toEqual(['e-any', 'e-both', 'e-serial'])
    expect(ids(searchCommands({ commands: envCommands, query: '', scope: { kind: 'all' }, now, env: 'ssh' })))
      .toEqual(['e-any', 'e-both', 'e-ssh'])
    expect(searchCommands({ commands: envCommands, query: '', scope: { kind: 'group', group: '串口' }, now, env: 'ssh' }).length)
      .toBe(0)
  })

  it('keeps buildScopes counts in sync with env', () => {
    expect(buildScopes(envCommands, { now, env: 'serial' })[0].count).toBe(3)
    expect(mustScope(buildScopes(envCommands, { now, env: 'serial' }), '系统').count).toBe(2)
    expect(buildScopes(envCommands, { now, env: 'ssh' }).find((s) => s.label === '串口')).toBeUndefined()
    expect(mustScope(buildScopes(envCommands, { now, env: 'ssh', extraGroups: ['串口'] }), '串口').count).toBe(0)
  })
})

describe('buildScopes', () => {
  it('orders virtual scopes and groups', () => {
    const scopes = buildScopes(commands, { groupOrder: ['系统', 'git'], extraGroups: ['空分组'], now })
    expect(scopes.slice(0, 4).map((s) => s.scope.kind)).toEqual(['all', 'recent', 'frequent', 'pinned'])
    expect(scopes[0].count).toBe(6)
    expect(scopes[1].count).toBe(3)
    expect(buildScopes(commands, { pinnedIds: ['c-mem'], now })[3].count).toBe(1)
    expect(scopes.slice(4).map((s) => s.label)).toEqual(['系统', 'git', '空分组', '日志', '网络'])
    expect(mustScope(scopes, '空分组').count).toBe(0)
    expect(scopes[4].depth).toBe(0)
  })

  it('computes nested group depth', () => {
    const nested = buildScopes(
      [cmd({ name: 'a', command: 'a', group: 'k8s/pod' }), cmd({ name: 'b', command: 'b', group: 'k8s' })],
      { now }
    )
    expect(nested.filter((s) => s.scope.kind === 'group').map((s) => [s.label, s.depth]))
      .toEqual([['k8s', 0], ['k8s/pod', 1]])
  })
})

describe('sameScope', () => {
  it('compares kind and group', () => {
    expect(sameScope({ kind: 'group', group: 'a' }, { kind: 'group', group: 'a' })).toBe(true)
    expect(sameScope({ kind: 'group', group: 'a' }, { kind: 'group', group: 'b' })).toBe(false)
    expect(sameScope({ kind: 'all' }, { kind: 'all' })).toBe(true)
    expect(sameScope({ kind: 'all' }, { kind: 'pinned' })).toBe(false)
  })
})
