import { useMemo } from 'react'
import type { Command, ConnKind } from '@shared/types'
import { DEFAULT_COMMAND_GROUP } from '@shared/defaultGroups'
import { prioritizeGroupsByContext, type SessionContext } from '@/lib/commandContext'
import {
  buildScopes,
  searchCommands,
  type RankedCommand,
  type Scope,
  type ScopeEntry,
  type SortMode
} from '@/lib/commandSearch'

export interface WallGroup {
  group: string
  items: RankedCommand[]
  contextMatched?: boolean
}

/** 命令中心的派生数据：范围索引、搜索结果、按钮墙分组与视觉顺序 */
export function useCenterResults({
  commands,
  query,
  scope,
  sort,
  pinnedIds,
  groupOrder,
  extraGroups,
  env,
  sessionContext,
  lang
}: {
  commands: Command[]
  query: string
  scope: Scope
  sort: SortMode
  pinnedIds: string[]
  groupOrder: string[]
  extraGroups: string[]
  env: ConnKind | undefined
  sessionContext?: SessionContext | null
  lang: string
}): {
  scopes: ScopeEntry[]
  results: RankedCommand[]
  wallMode: boolean
  wall: WallGroup[]
  displayList: RankedCommand[]
  resultIndexById: Map<string, number>
} {
  const scopes = useMemo(() => {
    void lang
    return buildScopes(commands, { groupOrder, extraGroups, pinnedIds, env })
  }, [commands, groupOrder, extraGroups, pinnedIds, env, lang])

  const results = useMemo(
    () => searchCommands({ commands, query, scope, sort, pinnedIds, env, sessionContext }),
    [commands, query, scope, sort, pinnedIds, env, sessionContext]
  )

  /**
   * 没输入关键字时用「分组堆叠按钮墙」呈现，而不是一行行列表。
   *
   * 这是用户的核心诉求：命令多了以后，靠滚长列表找一条命令本身就是错的交互，
   * 一屏铺开的按钮可以用眼睛直接扫到，不用先想关键字再搜。
   * 一旦输入了关键字，就退回列表 —— 那时结果需要按相关度排序，列表更合适。
   */
  const wallMode = query.trim().length === 0
  const wall = useMemo(() => {
    if (!wallMode) return []
    const order: string[] = []
    const map = new Map<string, typeof results>()
    for (const r of results) {
      /* 分组名是数据键（要拿去和 scope.group 比对），不能取当前语言的译文 */
      const g = r.command.group || DEFAULT_COMMAND_GROUP
      if (!map.has(g)) {
        map.set(g, [])
        order.push(g)
      }
      map.get(g)!.push(r)
    }
    const rawGroups = order.map((group) => ({ group, items: map.get(group) ?? [] }))
    return prioritizeGroupsByContext(rawGroups, (r) => r.command, sessionContext)
  }, [wallMode, results, sessionContext])

  /**
   * 当前视觉顺序。
   * 列表模式 = 相关度顺序；按钮墙模式 = 按分组铺开的顺序。
   * 键盘 ↑↓ 必须跟着视觉顺序走，否则光标会在屏幕上乱跳。
   */
  const displayList = useMemo(
    () => (wallMode ? wall.flatMap((g) => g.items) : results),
    [wallMode, wall, results]
  )

  /** id → displayList 下标：按钮墙上的悬停要能把光标设到「视觉位置」 */
  const resultIndexById = useMemo(() => {
    const map = new Map<string, number>()
    displayList.forEach((r, i) => map.set(r.command.id, i))
    return map
  }, [displayList])

  return { scopes, results, wallMode, wall, displayList, resultIndexById }
}
