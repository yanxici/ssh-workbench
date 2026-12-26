import type * as React from 'react'
import type { Dispatch, MouseEvent, SetStateAction } from 'react'
import type { Command } from '@shared/types'
import { isCommandDrag } from '@/lib/commandDrag'
import { runCommand } from '@/stores/executionStore'
import { CommandCard } from '../CommandCard'
import type { HitInfo } from './usePanelResults'

/**
 * 命令墙：列数由容器宽度决定（3 / 4 / 5 列，见 lib/commandWall.ts）。
 *
 * 卡片里只剩名字（最多两行），命令行与命中原因交给悬停浮层；
 * 状态（需确认 / 收藏 / 有变量）压缩成左边缘 2px 色条。
 * 一张卡固定 40px 高 —— 行是齐的，扫视时不会忽高忽低。
 */
export function CardGrid({
  group,
  items,
  cols,
  cursor,
  searching,
  flatIndexById,
  pinnedSet,
  contextMatchedSet,
  hitInfo,
  dragId,
  overId,
  setCursor,
  setDragId,
  setOverId,
  onEdit,
  onTogglePin,
  onContextMenu,
  onDropInGroup
}: {
  group: string
  items: Command[]
  cols: number
  cursor: number
  searching: boolean
  flatIndexById: Map<string, number>
  pinnedSet: Set<string>
  contextMatchedSet?: Set<string>
  hitInfo: Map<string, HitInfo>
  dragId: string | null
  overId: string | null
  setCursor: (i: number) => void
  setDragId: Dispatch<SetStateAction<string | null>>
  setOverId: Dispatch<SetStateAction<string | null>>
  onEdit: (c: Command) => void
  onTogglePin: (id: string) => void
  onContextMenu: (e: MouseEvent, c: Command) => void
  onDropInGroup: (group: string, targetId: string, draggedId: string) => void
}): React.JSX.Element {
  return (
    <div
      className="grid gap-1 pb-1"
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
    >
      {items.map((c) => {
        const idx = flatIndexById.get(c.id) ?? -1
        const pinned = pinnedSet.has(c.id)
        const contextMatched = contextMatchedSet?.has(c.id) === true
        const hit = hitInfo.get(c.id)
        return (
          <CommandCard
            key={c.id}
            command={c}
            pinned={pinned}
            contextMatched={contextMatched}
            active={idx >= 0 && idx === cursor}
            hit={hit}
            /*
             * 只有「搜到了、但名字里没有这个字」时才补一行命令片段。
             * 否则卡片看不出为什么它在结果里 —— 这是搜索态最难受的点。
             */
            showCommandLine={searching && !!hit && hit.cmdIndices.length > 0}
            dragging={dragId === c.id}
            dropTarget={overId === c.id && !!dragId && dragId !== c.id}
            onActivate={(e) => {
              if (idx >= 0) setCursor(idx)
              // Ctrl/⌘ + 单击 = 编辑，普通单击 = 执行
              if (e.ctrlKey || e.metaKey) onEdit(c)
              else runCommand(c)
            }}
            onEdit={() => onEdit(c)}
            onTogglePin={() => onTogglePin(c.id)}
            onContextMenu={(e) => onContextMenu(e, c)}
            onDragStart={(e) => {
              if (idx >= 0) setCursor(idx)
              setDragId(c.id)
              // 沿用终端区可识别的 MIME；额外的 text/plain 供 Electron 判定为可拖放
              e.dataTransfer.setData('application/x-ssh-command', c.id)
              e.dataTransfer.setData('text/plain', c.id)
              e.dataTransfer.effectAllowed = 'copyMove'
              // 缩略图保持干净，不带 id 文本
              const ghost = document.createElement('div')
              ghost.textContent = c.name
              ghost.className = 'rounded-md bg-panel px-2 py-1 text-xs text-ink'
              ghost.style.position = 'fixed'
              ghost.style.top = '-1000px'
              document.body.appendChild(ghost)
              e.dataTransfer.setDragImage(ghost, 8, 8)
              window.setTimeout(() => ghost.remove(), 0)
            }}
            onDragOver={(e) => {
              if (!isCommandDrag(e.dataTransfer.types)) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'copy'
              setOverId(c.id)
            }}
            onDragLeave={() => setOverId((t) => (t === c.id ? null : t))}
            onDrop={(e) => {
              e.preventDefault()
              const dragged =
                e.dataTransfer.getData('application/x-ssh-command') || dragId
              setDragId(null)
              setOverId(null)
              if (dragged && dragged !== c.id) onDropInGroup(group, c.id, dragged)
            }}
            onDragEnd={() => {
              setDragId(null)
              setOverId(null)
            }}
          />
        )
      })}
    </div>
  )
}
