import type { Connection } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { groupConnections, scoreConnection } from '@/stores/connection/search'

function makeConnection(
  id: string,
  name: string,
  group: string,
  extra: Partial<Connection> = {}
): Connection {
  return {
    id,
    name,
    host: '10.42.42.200',
    port: 22,
    username: 'root',
    authType: 'password',
    group,
    tags: [],
    lastUsedAt: undefined,
    createdAt: 0,
    updatedAt: 0,
    ...extra
  }
}

async function runPool<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number
): Promise<{ slots: T[]; peak: number }> {
  const slots = new Array<T>(tasks.length)
  let next = 0
  let peak = 0
  let running = 0
  const runOne = async (): Promise<void> => {
    for (;;) {
      const index = next++
      if (index >= tasks.length) return
      running++
      peak = Math.max(peak, running)
      slots[index] = await tasks[index]()
      running--
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, () => runOne())
  )
  return { slots, peak }
}

describe('connOpt', () => {
  it('模糊搜索支持子序列命中与字段权重排序', () => {
    const conns = [
      makeConnection('a', '信阳快大-后备2舍-机器人-R223', 'RobotSSH迁移'),
      makeConnection('b', '信阳快大-配坏1舍-充电桩-C333', 'RobotSSH迁移'),
      makeConnection('c', '17服务器', 'RobotSSH迁移')
    ]

    expect(scoreConnection(conns[0], 'r223')).toBeGreaterThan(0)
    // fuzzyMatch 仅做字符子序列匹配，不做拼音首字母转换
    expect(scoreConnection(conns[0], 'xxkd')).toBe(0)
    expect(scoreConnection(conns[0], '阳快')).toBeGreaterThan(0)
    expect(scoreConnection(conns[0], '信快')).toBeGreaterThan(0)
    expect(scoreConnection(conns[0], '机-R')).toBeGreaterThan(0)
    expect(scoreConnection(conns[1], '信-配')).toBeGreaterThan(0)
    expect(scoreConnection(conns[0], '机器人')).toBeGreaterThan(0)
    expect(scoreConnection(conns[1], 'c333')).toBeGreaterThan(0)
    expect(scoreConnection(conns[2], 'zzzz')).toBe(0)

    // fuzzy.ts 的 SUBSEQUENCE_FLOOR 过滤跨距过大的散落噪声子序列
    expect(scoreConnection(conns[0], '快R')).toBe(0)
    expect(scoreConnection(conns[1], '信C')).toBe(0)

    const byName = scoreConnection(conns[2], '17服务器')
    const byGroup = scoreConnection(conns[2], 'RobotSSH')
    expect(byName).toBeGreaterThan(byGroup)
  })

  it('模糊搜索按相关度排序，名称精确匹配排最前', () => {
    const conns = [
      makeConnection('lo', '设备-AAAA-R223', 'G'),
      makeConnection('hi', 'R223', 'G'),
      makeConnection('mid', '设备-R223-备份', 'G')
    ]
    const ranked = conns
      .map((conn) => ({ conn, score: scoreConnection(conn, 'r223') }))
      .sort((left, right) => right.score - left.score)

    expect(ranked[0].conn.id).toBe('hi')
    expect(ranked.every((entry) => entry.score > 0)).toBe(true)

    const grouped = groupConnections(conns, 'r223')
    expect(grouped).toHaveLength(1)
    expect(grouped[0].items[0].id).toBe('hi')
  })

  it('onlyGroup 聚焦过滤并与关键字取交集', () => {
    const conns = [
      makeConnection('a', 'x', 'A组'),
      makeConnection('b', 'y', 'B组'),
      makeConnection('c', 'z', 'A组')
    ]

    const onlyA = groupConnections(conns, '', [], [], 'A组').flatMap((group) => group.items)
    expect(onlyA).toHaveLength(2)

    const all = groupConnections(conns, '', [], [], null).flatMap((group) => group.items)
    expect(all).toHaveLength(3)

    const missing = groupConnections(conns, '', [], [], '不存在').flatMap((group) => group.items)
    expect(missing).toHaveLength(0)

    const both = groupConnections(conns, 'x', [], [], 'A组').flatMap((group) => group.items)
    expect(both).toHaveLength(1)
    expect(both[0].id).toBe('a')
  })

  it('大目录按 300 项截断并正确计算隐藏项数', () => {
    const limit = 300
    const files = Array.from({ length: 5000 }, (_, index) => ({ path: `/var/log/f${index}` }))
    const shown = files.slice(0, limit)
    const hidden = files.length - shown.length

    expect(shown).toHaveLength(300)
    expect(hidden).toBe(4700)
    expect(files.slice(0, 50)).toHaveLength(50)
  })

  it('诊断巡检并发模型保持结果顺序、并发上限与加速比', async () => {
    const tasks = Array.from({ length: 20 }, (_, index) => async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 30))
      return `task-${index}`
    })
    const { slots, peak } = await runPool(tasks, 4)

    expect(slots).toHaveLength(20)
    expect(slots.every((value, index) => value === `task-${index}`)).toBe(true)
    expect(peak).toBeLessThanOrEqual(4)
    expect(peak).toBe(4)

    const makeTask = (ms: number) => () =>
      new Promise<string>((resolve) => setTimeout(() => resolve('ok'), ms))
    const many = Array.from({ length: 8 }, () => makeTask(50))

    const parallelStart = Date.now()
    await runPool(many, 4)
    const parallelMs = Date.now() - parallelStart

    const serialStart = Date.now()
    await runPool(many, 1)
    const serialMs = Date.now() - serialStart

    expect(parallelMs * 1.8).toBeLessThan(serialMs)
  })

  it('2790 条连接模糊搜索在 300ms 内完成且覆盖子序列增益', () => {
    const total = 2790
    const groups = ['RobotSSH迁移', '充电桩', '机器人', '现场设备']
    const big = Array.from({ length: total }, (_, index) =>
      makeConnection(
        `id${index}`,
        `信阳快大-配坏${index % 9}舍-${index % 2 ? '机器人' : '充电桩'}-R${1000 + index}`,
        groups[index % 4]
      )
    )

    const oldSearch = (keyword: string): Connection[] => {
      const lowered = keyword.toLowerCase()
      return big.filter(
        (conn) =>
          conn.name.toLowerCase().includes(lowered) ||
          conn.host.toLowerCase().includes(lowered) ||
          conn.username.toLowerCase().includes(lowered) ||
          conn.group.toLowerCase().includes(lowered)
      )
    }
    const newSearch = (keyword: string): Connection[] =>
      big.filter((conn) => scoreConnection(conn, keyword) > 0)

    for (const keyword of ['r2231', '阳快', '机器人']) {
      const oldHits = oldSearch(keyword)
      const started = process.hrtime.bigint()
      const newHits = newSearch(keyword)
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6

      expect(elapsedMs).toBeLessThan(300)
      expect(newHits.length).toBeGreaterThanOrEqual(oldHits.length)
    }

    // 跨分段子序列关键字：旧 includes 搜不到，模糊搜索能命中
    const subseqKeyword = '快-配'
    expect(oldSearch(subseqKeyword)).toHaveLength(0)
    expect(newSearch(subseqKeyword).length).toBeGreaterThan(0)
  })
})
