/**
 * 命令检索核心（纯函数，便于单测）。
 *
 * 解决的老问题：旧实现只有「关键字小写 includes」，于是
 *   ① 命令一多就必须靠搜索，搜索框还默认收起；
 *   ② 输 `lsblk` 能中，输 `lbk` / `查看磁盘` 的中途字就没了；
 *   ③ 结果永远按分组 + sortOrder 排，常用命令沉在下面。
 *
 * 现在的检索分三层：
 *   范围（scope）→ 打分（模糊匹配 + 字段权重 + 使用热度）→ 排序
 *
 * scope 是虚拟分组，与真实分组（命令的 group 字段）并列出现在左侧索引里：
 *   all / recent（最近用过）/ frequent（最常用）/ pinned（置顶收藏）/ 具体分组名
 */

import type { Command, ConnKind } from '@shared/types'
import { appliesTo } from '@shared/commandEnv'
import { tNow } from '../i18n/core'
import { DEFAULT_COMMAND_GROUP } from '@shared/defaultGroups'
import { SYNONYMS } from '../i18n/synonyms'
import { matchesCommandContext, type SessionContext } from './commandContext'
import { commandPreviewText } from './commandMacro'
import { fuzzyMatch, type FuzzyMatch } from './fuzzy'
import { matchPinyinInitials } from './pinyin'

export type ScopeKind = 'all' | 'recent' | 'frequent' | 'pinned' | 'group'

export interface Scope {
  kind: ScopeKind
  /** kind = 'group' 时的分组名 */
  group?: string
}

export type SortMode = 'smart' | 'name' | 'recent' | 'frequent'

export interface RankedCommand {
  command: Command
  score: number
  /** 命令名高亮区间 */
  nameIndices: number[]
  /** 命令文本高亮区间 */
  cmdIndices: number[]
  /** 命中来源，用于列表上的「为什么它在结果里」提示 */
  hit: 'name' | 'command' | 'description' | 'group' | 'context' | 'usage'
  /** 命中的是中英别名时，记录是哪个别名（UI 显示「≈磁盘」） */
  via?: string
  /** 是否命中当前活跃会话上下文 */
  contextMatched?: boolean
}

/** 最近使用的时间窗口：30 天内用过的才算「最近」 */
const RECENT_WINDOW = 30 * 24 * 3600 * 1000
/** 「最常用」门槛：至少用过 1 次 */
const FREQUENT_MIN = 1

export function inScope(
  c: Command,
  scope: Scope,
  opts: { pinnedIds?: string[]; now?: number } = {}
): boolean {
  const now = opts.now ?? Date.now()
  switch (scope.kind) {
    case 'all':
      return true
    case 'recent':
      return !!c.lastUsedAt && now - c.lastUsedAt < RECENT_WINDOW
    case 'frequent':
      return c.useCount >= FREQUENT_MIN
    case 'pinned':
      return (opts.pinnedIds ?? []).includes(c.id)
    case 'group':
      /* 分组名是数据键：这里要比的是库里的值，不能跟随界面语言 */
      return (c.group || DEFAULT_COMMAND_GROUP) === scope.group
  }
}

/**
 * 热度分：使用次数取对数（避免一条用得极多的命令永远霸榜），
 * 最近使用给一次衰减加分（用过的旧命令会重新浮上来）。
 */
export function usageScore(c: Command, now = Date.now()): number {
  const count = Math.log2(1 + Math.max(0, c.useCount)) * 26
  if (!c.lastUsedAt) return count
  const ageDays = (now - c.lastUsedAt) / 86_400_000
  const recency = 40 * Math.exp(-ageDays / 7)
  return count + recency
}

function matchField(
  text: string,
  term: string,
  demandDirect: boolean
): FuzzyMatch | null {
  const f = fuzzyMatch(text, term)
  const validFuzzy = f && (!demandDirect || f.direct) ? f : null
  const p = matchPinyinInitials(text, term)
  if (!validFuzzy) return p
  if (!p) return validFuzzy
  return p.score > validFuzzy.score ? p : validFuzzy
}

function mergeIndices(a: number[], b: number[]): number[] {
  if (a.length === 0) return b
  if (b.length === 0) return a
  return [...new Set([...a, ...b])].sort((x, y) => x - y)
}

/**
 * 主检索入口。
 * @returns 已排序的结果；query 为空时就是「按 scope + 排序模式」的浏览列表
 */
export function searchCommands({
  commands,
  query,
  scope,
  sort = 'smart',
  pinnedIds,
  env,
  sessionContext,
  now = Date.now()
}: {
  commands: Command[]
  query: string
  scope: Scope
  sort?: SortMode
  /** 收藏置顶的命令 id（历史记录「收藏为命令」入口会写进来） */
  pinnedIds?: string[]
  /** 当前活动会话的连接类型；缺省不过滤 */
  env?: ConnKind
  /** 当前活跃会话上下文；匹配时自动提升排序并标出「匹配」徽章 */
  sessionContext?: SessionContext | null
  now?: number
}): RankedCommand[] {
  const pinned = new Set(pinnedIds ?? [])
  const q = query.trim()
  const terms = q ? q.split(/\s+/).filter(Boolean) : []
  /** 同义扩展只在「直接查询没命中」时兜底，权重打八折，不会盖过真实命中 */
  const aliases = q && terms.length === 1 ? synonymsOf(q) : []
  const out: RankedCommand[] = []

  for (const c of commands) {
    if (!appliesTo(c, env)) continue
    if (!inScope(c, scope, { pinnedIds, now })) continue
    const contextMatched = matchesCommandContext(c, sessionContext)

    if (!q) {
      out.push({
        command: c,
        // 浏览模式下：会话上下文匹配与收藏置顶均上浮，同级内部仍按使用热度排
        score: usageScore(c, now) + (pinned.has(c.id) ? 1000 : 0) + (contextMatched ? 2000 : 0),
        nameIndices: [],
        cmdIndices: [],
        hit: 'usage',
        contextMatched
      })
      continue
    }

    /**
     * 对单个查询词打分：返回各字段里最好的那个候选（同时支持模糊匹配与拼音首字母匹配）。
     * demandDirect = true 用于别名兜底 —— 别名表里的词很短（df / ss / ip / ls），
     * 走子序列会给「错误关键字汇总」(f…d) 这类噪声开门，只认子串/拼音命中。
     */
    const scoreOne = (
      term: string,
      demandDirect: boolean
    ): { score: number; nameIndices: number[]; cmdIndices: number[]; hit: RankedCommand['hit'] } | null => {
      const nameM = matchField(c.name, term, demandDirect)
      const cmdM = matchField(commandPreviewText(c), term, demandDirect)
      const descM = matchField(c.description ?? '', term, demandDirect)
      const groupM = matchField(c.group || DEFAULT_COMMAND_GROUP, term, demandDirect)
      const ctxM = c.contextMatch ? matchField(c.contextMatch, term, demandDirect) : null

      // 字段权重：名字 > 命令原文 > 分组 > 上下文标签 > 描述
      const candidates: Array<{
        score: number
        nameIndices: number[]
        cmdIndices: number[]
        hit: RankedCommand['hit']
      }> = []

      if (nameM) {
        candidates.push({
          score: nameM.score * 3,
          nameIndices: nameM.indices,
          cmdIndices: [],
          hit: 'name'
        })
      }
      if (cmdM) {
        candidates.push({
          score: cmdM.score * 2,
          nameIndices: [],
          cmdIndices: cmdM.indices,
          hit: 'command'
        })
      }
      if (groupM) {
        candidates.push({ score: groupM.score, nameIndices: [], cmdIndices: [], hit: 'group' })
      }
      if (ctxM) {
        candidates.push({ score: ctxM.score * 0.9, nameIndices: [], cmdIndices: [], hit: 'context' })
      }
      if (descM) {
        candidates.push({
          score: descM.score * 0.6,
          nameIndices: [],
          cmdIndices: [],
          hit: 'description'
        })
      }
      if (candidates.length === 0) return null
      return candidates.reduce((a, b) => (b.score > a.score ? b : a))
    }

    const scoreTermWithAlias = (
      term: string,
      termAliases: string[]
    ): {
      score: number
      nameIndices: number[]
      cmdIndices: number[]
      hit: RankedCommand['hit']
      via?: string
    } | null => {
      const direct = scoreOne(term, false)
      if (direct) return direct
      let fallback: {
        score: number
        nameIndices: number[]
        cmdIndices: number[]
        hit: RankedCommand['hit']
        via?: string
      } | null = null
      for (const alias of termAliases) {
        const m = scoreOne(alias, true)
        if (!m) continue
        const discounted = m.score * 0.8
        if (!fallback || discounted > fallback.score) {
          fallback = { ...m, score: discounted, via: alias }
        }
      }
      return fallback
    }

    let best: {
      score: number
      nameIndices: number[]
      cmdIndices: number[]
      hit: RankedCommand['hit']
      via?: string
    } | null = scoreTermWithAlias(q, aliases)

    // 多词空格分隔 AND 匹配：整串未直接命中时，要求每个词都至少命中一个字段（含拼音首字母）
    if (!best && terms.length > 1) {
      let totalScore = 0
      let nameIndices: number[] = []
      let cmdIndices: number[] = []
      let topHit: RankedCommand['hit'] = 'description'
      let topHitScore = -1
      let via: string | undefined
      let allMatched = true

      for (const term of terms) {
        const m = scoreTermWithAlias(term, synonymsOf(term))
        if (!m) {
          allMatched = false
          break
        }
        totalScore += m.score
        nameIndices = mergeIndices(nameIndices, m.nameIndices)
        cmdIndices = mergeIndices(cmdIndices, m.cmdIndices)
        if (m.score > topHitScore) {
          topHitScore = m.score
          topHit = m.hit
        }
        if (!via && m.via) via = m.via
      }

      if (allMatched) {
        best = {
          score: totalScore / terms.length,
          nameIndices,
          cmdIndices,
          hit: topHit,
          via
        }
      }
    }
    if (!best) continue

    out.push({
      command: c,
      score:
        best.score +
        usageScore(c, now) * 0.5 +
        (pinned.has(c.id) ? 60 : 0) +
        (contextMatched ? 120 : 0),
      nameIndices: best.nameIndices,
      cmdIndices: best.cmdIndices,
      hit: best.hit,
      via: best.via,
      contextMatched
    })
  }

  const byName = (a: RankedCommand, b: RankedCommand): number =>
    a.command.name.localeCompare(b.command.name, 'zh-CN')

  out.sort((a, b) => {
    if (sort === 'name') return byName(a, b)
    if (sort === 'recent') {
      const d = (b.command.lastUsedAt ?? 0) - (a.command.lastUsedAt ?? 0)
      return d !== 0 ? d : byName(a, b)
    }
    if (sort === 'frequent') {
      const d = b.command.useCount - a.command.useCount
      return d !== 0 ? d : byName(a, b)
    }
    // smart：分数优先，同分按名称稳定排列
    if (Math.abs(a.score - b.score) > 0.5) return b.score - a.score
    return byName(a, b)
  })

  return out
}

/** 左侧索引项：虚拟范围 + 真实分组（带条目数），可折叠层级分组用 '/' 前缀树 */
export interface ScopeEntry {
  scope: Scope
  label: string
  count: number
  /** 层级深度（group 中含 '/' 时用于缩进） */
  depth: number
}

/**
 * 生成左侧范围索引。
 * 真实分组按 groupOrder 排序，`a/b` 这种带斜杠的分组会按层级展示（缩进）。
 */
export function buildScopes(
  commands: Command[],
  {
    groupOrder = [],
    extraGroups = [],
    pinnedIds,
    env,
    now = Date.now()
  }: {
    groupOrder?: string[]
    extraGroups?: string[]
    pinnedIds?: string[]
    /** 当前活动会话的连接类型；缺省不过滤 */
    env?: ConnKind
    now?: number
  }
): ScopeEntry[] {
  const pinned = new Set(pinnedIds ?? [])
  /**
   * 范围索引里的计数必须与列表内容一致。
   * 若「全部命令」显示 41 条、点进去只有 36 条，用户会以为命令丢了；
   * 所以环境过滤要在统计之前做完，而不是留给列表渲染时再滤。
   */
  const pool = env ? commands.filter((c) => appliesTo(c, env)) : commands
  const counts = new Map<string, number>()
  for (const c of pool) {
    const key = c.group || DEFAULT_COMMAND_GROUP
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const g of extraGroups) if (g && !counts.has(g)) counts.set(g, 0)

  const recent = pool.filter((c) => inScope(c, { kind: 'recent' }, { now })).length
  const frequent = pool.filter((c) => inScope(c, { kind: 'frequent' }, { now })).length
  const pinCount = pool.filter((c) => pinned.has(c.id)).length

  const entries: ScopeEntry[] = [
    { scope: { kind: 'all' }, label: tNow('cmd.scope.all'), count: pool.length, depth: 0 },
    { scope: { kind: 'recent' }, label: tNow('cmd.scope.recent'), count: recent, depth: 0 },
    { scope: { kind: 'frequent' }, label: tNow('cmd.scope.frequent'), count: frequent, depth: 0 },
    { scope: { kind: 'pinned' }, label: tNow('cmd.scope.pinned'), count: pinCount, depth: 0 }
  ]

  const orderRank = new Map(groupOrder.map((g, i) => [g, i]))
  const groups = [...counts.keys()].sort((a, b) => {
    const ra = orderRank.get(a)
    const rb = orderRank.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.localeCompare(b, 'zh-CN')
  })

  for (const g of groups) {
    entries.push({
      scope: { kind: 'group', group: g },
      label: g,
      count: counts.get(g) ?? 0,
      depth: Math.max(0, g.split('/').length - 1)
    })
  }

  return entries
}

/** 判断两个 scope 是否等价（用于选中态比较） */
export function sameScope(a: Scope, b: Scope): boolean {
  return a.kind === b.kind && (a.kind !== 'group' || a.group === b.group)
}

/* ------------------------------------------------------------------ *
 *  中英别名：命令名基本是中文（「查看磁盘占用」），命令文本是英文（df -h）。
 *  用户却常按英文想事 —— 敲 disk 找不到「磁盘占用」，敲 内存 找不到 free -m。
 *
 *  收词原则：只收「有辨识度」的词。dev / ip / config / current / image / unit
 *  这类在任意 shell 文本里都能撞上的通用词一律不收 —— 收进来就等于
 *  敲一次 串口 把 /dev/xxx 相关全捞一遍。宁可少扩展，也不要脏结果。
 *  短词（df / ps / ss）由用户直接输入就能命中，不需要当别名。
 * ------------------------------------------------------------------ */

/** 把查询词扩展为「同义的另一半」：返回额外用于匹配的词（不含原词） */
export function synonymsOf(query: string): string[] {
  const q = query.trim().toLowerCase()
  // 单字符扩展开销大且噪声高，直接不扩展
  if (q.length < 2) return []
  const out = new Set<string>()
  for (const pair of SYNONYMS) {
    const inZh = pair.zh.some((z) => z.includes(q) || q.includes(z))
    // 英文只认「前缀」或「被包含」，避免 a / i 这类短字母把整张表拉进来
    const inEn = pair.en.some((e) => e.startsWith(q) || (q.length >= 3 && q.includes(e)))
    if (!inZh && !inEn) continue
    for (const w of pair.zh) if (w !== q) out.add(w)
    for (const w of pair.en) if (w !== q) out.add(w)
  }
  return [...out]
}
