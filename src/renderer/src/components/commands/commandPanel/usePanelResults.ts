import { useMemo } from 'react'
import type { Command, ConnKind } from '@shared/types'
import { DEFAULT_COMMAND_GROUP } from '@shared/defaultGroups'
import { groupCommands } from '@/stores/commandStore'
import { matchesCommandContext, type SessionContext } from '@/lib/commandContext'
import { searchCommands, type Scope, type SortMode } from '@/lib/commandSearch'

export interface HitInfo {
  via?: string
  nameIndices: number[]
  cmdIndices: number[]
}

export interface PanelGroup {
  group: string
  items: Command[]
  contextMatched?: boolean
}

/** 按面板折叠与筛选状态计算键盘导航的扁平顺序（与 GroupSection 展开口径一致） */
export function flattenPanelGroups(
  groups: readonly PanelGroup[],
  collapsed: Record<string, boolean>,
  searching: boolean,
  scopeKind: Scope['kind']
): Command[] {
  return groups.flatMap((g) =>
    collapsed[g.group] && !searching && scopeKind === 'all' ? [] : g.items
  )
}

/** 常用命令面板的派生数据：打分结果、分组归拢、键盘导航顺序与计数 */
export function usePanelResults({
  commands,
  keyword,
  scope,
  sort,
  pinnedIds,
  env,
  sessionContext,
  extraGroups,
  groupOrder,
  collapsed,
  searching,
  filtered
}: {
  commands: Command[]
  keyword: string
  scope: Scope
  sort: SortMode
  pinnedIds: string[]
  env: ConnKind | undefined
  sessionContext?: SessionContext | null
  extraGroups: string[] | undefined
  groupOrder: string[] | undefined
  collapsed: Record<string, boolean>
  searching: boolean
  filtered: boolean
}): {
  hitInfo: Map<string, HitInfo>
  groups: PanelGroup[]
  flat: Command[]
  flatIndexById: Map<string, number>
  pinnedSet: Set<string>
  contextMatchedSet: Set<string>
  visibleCount: number
} {
  /**
   * 结果集：
   *   无筛选 → 沿用 groupCommands（保留空分组、分组顺序、折叠及上下文自动置顶）
   *   有筛选 → 用 searchCommands 打分排序，再按分组归拢（组内顺序 = 相关度）
   */
  const ranked = useMemo(
    () =>
      filtered
        ? searchCommands({ commands, query: keyword, scope, sort, pinnedIds, env, sessionContext })
        : [],
    [filtered, commands, keyword, scope, sort, pinnedIds, env, sessionContext]
  )

  /** 命中元信息（别名 / 高亮区间），按命令 id 索引，只在搜索态下有值 */
  const hitInfo = useMemo(() => {
    const map = new Map<string, HitInfo>()
    for (const r of ranked) {
      map.set(r.command.id, {
        via: r.via,
        nameIndices: r.nameIndices,
        cmdIndices: r.cmdIndices
      })
    }
    return map
  }, [ranked])

  const groups = useMemo(() => {
    if (!filtered)
      return groupCommands(
        commands,
        keyword,
        extraGroups ?? [],
        groupOrder ?? [],
        env,
        sessionContext
      )

    /*
     * 分组名是数据键：这里拼的是 map 的 key，后面还要和 scope.group、
     * settings.commandGroups 比对，所以必须用库里的常量而不是当前语言的译文。
     * 旧实现取 translate('cmd.defaultGroup')，英文界面下会把未分组命令
     * 归到 'Default' 组，与左侧索引里的 '默认' 对不上。
     */
    const map = new Map<string, Command[]>()
    for (const r of ranked) {
      const key = r.command.group || DEFAULT_COMMAND_GROUP
      const list = map.get(key)
      if (list) list.push(r.command)
      else map.set(key, [r.command])
    }
    // 搜索态下高亮分区也有意义：命中密集的组排前面
    const score = new Map<string, number>()
    const matched = new Map<string, boolean>()
    for (const r of ranked) {
      const key = r.command.group || DEFAULT_COMMAND_GROUP
      score.set(key, Math.max(score.get(key) ?? 0, r.score))
      if (r.contextMatched) matched.set(key, true)
    }
    return [...map.keys()]
      .sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0))
      .map((group) => ({
        group,
        items: map.get(group) ?? [],
        contextMatched: matched.get(group) === true
      }))
  }, [filtered, commands, keyword, extraGroups, groupOrder, ranked, env, sessionContext])

  /** 扁平化的结果顺序，用于键盘 ↑↓ 导航 */
  const flat = useMemo(
    () => flattenPanelGroups(groups, collapsed, searching, scope.kind),
    [groups, collapsed, searching, scope.kind]
  )

  /**
   * id → 扁平索引。
   * 原实现把 `flat.findIndex(...)` 放在每个卡片里，卡片多了就是 O(n²)：
   * 100 条命令要扫描 10000 次，鼠标一动（setCursor）再来一遍。
   */
  const flatIndexById = useMemo(() => {
    const map = new Map<string, number>()
    flat.forEach((c, i) => map.set(c.id, i))
    return map
  }, [flat])

  /** 收藏 id 集合：原来每个卡片都 includes 一次数组 */
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds])

  /** 命中当前活跃会话上下文的命令 id 集合 */
  const contextMatchedSet = useMemo(() => {
    const set = new Set<string>()
    if (!sessionContext) return set
    for (const c of commands) {
      if (matchesCommandContext(c, sessionContext)) set.add(c.id)
    }
    return set
  }, [commands, sessionContext])

  /** 头部计数显示「当前环境可见的条数」—— 与列表一致，否则数字和内容对不上 */
  const visibleCount = useMemo(
    () => groups.reduce((n, g) => n + g.items.length, 0),
    [groups]
  )

  return { hitInfo, groups, flat, flatIndexById, pinnedSet, contextMatchedSet, visibleCount }
}
