import { useMemo, useState, type DragEvent } from 'react'
import type { Command } from '@shared/types'
import { groupCommands } from '@/stores/commandStore'
import { moveItem, placeRelative } from '@/lib/groupOrder'

const GROUP_MIME = 'application/x-ssh-cmd-group'

export interface GroupDrop {
  group: string
  after: boolean
}

/** 分组排序：右键菜单「上移/下移/置顶/置底」与分组标题拖拽换序共用一份全量分组名 */
export function useGroupOrdering({
  commands,
  extraGroups,
  groupOrder,
  horizontal,
  setGroupOrder
}: {
  commands: Command[]
  extraGroups: string[] | undefined
  groupOrder: string[] | undefined
  horizontal: boolean
  setGroupOrder: (order: string[]) => Promise<unknown>
}): {
  allGroupNames: string[]
  dragGroup: string | null
  groupDrop: GroupDrop | null
  moveGroupTo: (group: string, to: number) => void
  onGroupDragStart: (e: DragEvent<HTMLDivElement>, group: string) => void
  onGroupDragEnd: () => void
  handleGroupDragOver: (e: DragEvent<HTMLDivElement>, group: string) => void
  handleGroupDrop: (e: DragEvent<HTMLDivElement>, group: string) => void
} {
  /** 全部分组名（不受搜索过滤影响），排序操作基于它 */
  const allGroupNames = useMemo(
    () => groupCommands(commands, '', extraGroups ?? [], groupOrder ?? []).map((g) => g.group),
    [commands, extraGroups, groupOrder]
  )
  const [dragGroup, setDragGroup] = useState<string | null>(null)
  const [groupDrop, setGroupDrop] = useState<GroupDrop | null>(null)

  const moveGroupTo = (group: string, to: number): void => {
    const from = allGroupNames.indexOf(group)
    if (from < 0 || from === to) return
    void setGroupOrder(moveItem(allGroupNames, from, to))
  }

  const onGroupDragStart = (e: DragEvent<HTMLDivElement>, group: string): void => {
    setDragGroup(group)
    e.dataTransfer.setData(GROUP_MIME, group)
    e.dataTransfer.effectAllowed = 'move'
  }

  const onGroupDragEnd = (): void => {
    setDragGroup(null)
    setGroupDrop(null)
  }

  /** 拖到分组容器上：按鼠标在前半/后半决定放在它之前还是之后 */
  const handleGroupDragOver = (e: DragEvent<HTMLDivElement>, group: string): void => {
    if (!dragGroup || !e.dataTransfer.types.includes(GROUP_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const rect = e.currentTarget.getBoundingClientRect()
    const after = horizontal
      ? e.clientX > rect.left + rect.width / 2
      : e.clientY > rect.top + Math.min(rect.height, 28) / 2
    if (groupDrop?.group !== group || groupDrop.after !== after) setGroupDrop({ group, after })
  }

  const handleGroupDrop = (e: DragEvent<HTMLDivElement>, group: string): void => {
    if (!dragGroup || !e.dataTransfer.types.includes(GROUP_MIME)) return
    e.preventDefault()
    const after = groupDrop?.group === group ? groupDrop.after : false
    const next = placeRelative(allGroupNames, dragGroup, group, after)
    setDragGroup(null)
    setGroupDrop(null)
    if (next.join('\u0000') !== allGroupNames.join('\u0000')) void setGroupOrder(next)
  }

  return {
    allGroupNames,
    dragGroup,
    groupDrop,
    moveGroupTo,
    onGroupDragStart,
    onGroupDragEnd,
    handleGroupDragOver,
    handleGroupDrop
  }
}
