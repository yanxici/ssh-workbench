import type { Connection } from '@shared/types'
import { fuzzyMatch } from '@/lib/fuzzy'
import { DEFAULT_GROUP } from './groupPrefs'

export interface ConnectionGroup {
  group: string
  items: Connection[]
}

/**
 * 单条连接的相关度打分。
 *
 * 匹配策略（精准度优先，避免 NAT 同 IP 误命中上千条）：
 * - 对结构化字段（host / port / host:port / username / serial.path）只做**连续子串匹配**
 *   （hit.direct === true）：否则在数千台共用同一 NAT IP（如 10.42.42.200）的设备里
 *   搜索 `1022` 会被子序列匹配到 `10.42.42.200`，一下子吐出全部设备。
 * - 当查询本身是纯数字/IP/端口/编号样式（如 `1022`、`3001`、`10.42.42.200:41506`）时，
 *   对名称/标签/分组同样只做连续子串匹配，避免 `1022` 跨字符误命中 `v1-0-2-2`。
 * - 其余字母/中文查询（如 `r223` → 「机器人-R223」、`盘空` → 「查看磁盘空间」）
 *   在名称/标签/分组上继续保留 fuzzy 子序列匹配。
 *
 * 权重理由：名字最能代表意图；主机/端口/串口次之；用户名、标签、分组递减。
 */
const FIELD_WEIGHT = { name: 1000, host: 500, port: 450, username: 400, tag: 200, group: 100 } as const

/** 纯数字/IP/端口/路径分隔符组成的查询视为结构化编号查询，禁止跳字子序列匹配 */
const STRUCTURED_QUERY_RE = /^[\d.:/\\-]+$/

function directMatch(text: string | undefined, kw: string): number {
  if (!text) return 0
  const hit = fuzzyMatch(text, kw)
  return hit && hit.direct ? hit.score : 0
}

export interface ConnectionMatch {
  connection: Connection
  score: number
}

export function scoreConnection(c: Connection, kw: string): number {
  const q = kw.trim()
  if (!q) return 0

  const structured = STRUCTURED_QUERY_RE.test(q)
  const matchFree = (text: string): number => {
    const hit = fuzzyMatch(text, q)
    if (!hit) return 0
    if (structured && !hit.direct) return 0
    return hit.score
  }

  let best = 0

  const nameScore = matchFree(c.name)
  if (nameScore > 0) best = Math.max(best, nameScore + FIELD_WEIGHT.name)

  const hostScore = directMatch(c.host, q)
  if (hostScore > 0) best = Math.max(best, hostScore + FIELD_WEIGHT.host)

  if (c.port > 0) {
    const portScore = directMatch(String(c.port), q)
    if (portScore > 0) best = Math.max(best, portScore + FIELD_WEIGHT.port)

    if (c.host) {
      const hostPortScore = directMatch(`${c.host}:${c.port}`, q)
      if (hostPortScore > 0) best = Math.max(best, hostPortScore + FIELD_WEIGHT.host)
    }
  }

  if (c.serial?.path) {
    const serialScore = directMatch(c.serial.path, q)
    if (serialScore > 0) best = Math.max(best, serialScore + FIELD_WEIGHT.host)
  }

  const userScore = directMatch(c.username, q)
  if (userScore > 0) best = Math.max(best, userScore + FIELD_WEIGHT.username)

  for (const t of c.tags) {
    const tagScore = matchFree(t)
    if (tagScore > 0) best = Math.max(best, tagScore + FIELD_WEIGHT.tag)
  }

  const groupScore = matchFree(c.group || DEFAULT_GROUP)
  if (groupScore > 0) best = Math.max(best, groupScore + FIELD_WEIGHT.group)

  return best
}

/**
 * 过滤 + 按分组聚合并排序（最近使用的排前面）。
 *
 * 空分组也要出现在列表里 —— 用户新建分组后立刻能看到并往里放连接，
 * 否则「新建分组」点了像没反应。空分组只来自 settings.connectionGroups。
 *
 * 搜索时组内按相关度排（而不是最近使用）：用户输关键字就是要找最匹配的那条，
 * 最近使用在这里是干扰项。
 */
export function groupConnections(
  connections: Connection[],
  keyword: string,
  extraGroups: string[] = [],
  order: string[] = [],
  /** 只看这一组（侧栏点分组名进入的「聚焦」态）；null/undefined = 全部 */
  onlyGroup?: string | null
): ConnectionGroup[] {
  const kw = keyword.trim()
  // 聚焦某组时先按组裁剪，再做关键字匹配 —— 两者的交集才是用户要的
  const scoped = onlyGroup
    ? connections.filter((c) => (c.group || DEFAULT_GROUP) === onlyGroup)
    : connections
  let filtered: Connection[]
  /** 搜索态下的相关度表，用于组内排序 */
  let scoreById: Map<string, number> | null = null

  if (kw) {
    const scored: ConnectionMatch[] = []
    for (const c of scoped) {
      const score = scoreConnection(c, kw)
      if (score > 0) scored.push({ connection: c, score })
    }
    // 相关度只在搜索态需要，非搜索态避免多建一个 Map
    scoreById = new Map(scored.map((s) => [s.connection.id, s.score]))
    filtered = scored.map((s) => s.connection)
  } else {
    filtered = scoped
  }

  const map = new Map<string, Connection[]>()
  for (const c of filtered) {
    const key = c.group || DEFAULT_GROUP
    const list = map.get(key)
    if (list) list.push(c)
    else map.set(key, [c])
  }

  /*
   * 搜索时只显示有命中的分组：空分组在搜索语境下是噪音，
   * 用户找的是某条连接，不是某个还没放东西的目录。
   */
  if (!kw) {
    for (const g of extraGroups) {
      if (!g || !g.trim() || map.has(g)) continue
      // 聚焦态下只保留被聚焦的那个空分组
      if (onlyGroup && g !== onlyGroup) continue
      map.set(g, [])
    }
  }

  const rank = new Map(order.map((g, i) => [g, i]))
  const byName = (a: string, b: string): number => {
    const ra = rank.get(a)
    const rb = rank.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.localeCompare(b, 'zh-CN')
  }

  return [...map.entries()]
    .sort(([a], [b]) => byName(a, b))
    .map(([group, items]) => ({
      group,
      items: [...items].sort((a, b) => {
        if (scoreById) {
          const d = (scoreById.get(b.id) ?? 0) - (scoreById.get(a.id) ?? 0)
          if (d !== 0) return d
        }
        return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)
      })
    }))
}
