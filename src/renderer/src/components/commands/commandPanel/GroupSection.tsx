import type * as React from 'react'
import type { DragEvent, MouseEvent, ReactNode } from 'react'
import { ChevronRight, GripVertical, Pencil, Plus, Trash2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import type { GroupDrop } from './useGroupOrdering'

/**
 * 一个分组区块：拖拽换序落点指示 + 分组标题（折叠 / 组内新建 / 重命名 / 删除）+ 卡片网格。
 * 卡片网格由调用方以 children 传入，折叠态不渲染。
 */
export function GroupSection({
  group,
  count,
  contextMatched = false,
  horizontal,
  searching,
  isCollapsed,
  dragGroup,
  groupDrop,
  onGroupDragOver,
  onGroupDrop,
  onGroupDragStart,
  onGroupDragEnd,
  onGroupContextMenu,
  onToggle,
  onNewInGroup,
  onRename,
  onDelete,
  children
}: {
  group: string
  count: number
  contextMatched?: boolean
  horizontal: boolean
  searching: boolean
  isCollapsed: boolean
  dragGroup: string | null
  groupDrop: GroupDrop | null
  onGroupDragOver: (e: DragEvent<HTMLDivElement>, group: string) => void
  onGroupDrop: (e: DragEvent<HTMLDivElement>, group: string) => void
  onGroupDragStart: (e: DragEvent<HTMLDivElement>, group: string) => void
  onGroupDragEnd: () => void
  onGroupContextMenu: (e: MouseEvent, group: string) => void
  onToggle: (group: string) => void
  onNewInGroup: (group: string) => void
  onRename: (group: string) => void
  onDelete: (group: string) => void
  children: ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      className={cn(
        horizontal &&
          'h-full rail-w shrink-0 overflow-y-auto rounded-md border border-edge-soft bg-panel/50 px-1 pt-1',
        'relative mb-1',
        dragGroup === group && 'opacity-40'
      )}
      onDragOver={(e) => onGroupDragOver(e, group)}
      onDrop={(e) => onGroupDrop(e, group)}
    >
      {groupDrop?.group === group && dragGroup && dragGroup !== group && (
        <span
          className={cn(
            'pointer-events-none absolute z-10 rounded-full bg-accent',
            horizontal
              ? cn('inset-y-0 w-[2px]', groupDrop.after ? 'right-[-5px]' : 'left-[-5px]')
              : cn('inset-x-0 h-[2px]', groupDrop.after ? 'bottom-[-3px]' : 'top-[-3px]')
          )}
        />
      )}
      <div
        className={cn(
          'group/hdr flex w-full items-center gap-1',
          /*
           * 分组标题吸顶。命令墙一屏放不下 10 个分组，往下滚两屏之后
           * 眼前只剩一片按钮，看不出自己还在哪个分组里 —— 分组一多，
           * 「知道自己在哪」比「少占一行」重要。
           * 只有竖排需要吸顶；横排是每分组一列，列头本来就一直在。
           */
          !horizontal &&
            /*
             * 吸顶条压到 20px：展开态原来占 26px，10 个分组就是 60px，
             * 等于白扔掉一行半卡片。名称和数量留在外面，其余 hover 才出。
             */
            'sticky top-0 z-10 -mx-0.5 rounded-sm bg-panel px-0.5 pb-px pt-px'
        )}
        draggable={!searching}
        onDragStart={(e) => onGroupDragStart(e, group)}
        onDragEnd={onGroupDragEnd}
        onContextMenu={(e) => onGroupContextMenu(e, group)}
        title={searching ? undefined : t('cmd.panel.groupHeaderTitle')}
      >
        {!searching && (
          <GripVertical
            size={9}
            className="-mr-1 shrink-0 cursor-grab text-ink-3/40 opacity-0 transition-opacity group-hover/hdr:opacity-100"
          />
        )}
        <button
          className="flex min-w-0 flex-1 cursor-default items-center gap-1 rounded-sm px-1 py-0 text-3xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
          onClick={() => onToggle(group)}
        >
          <ChevronRight
            size={9}
            className={cn('chev-rot shrink-0', !isCollapsed && 'rotate-90')}
          />
          <span className="truncate">{group}</span>
          {contextMatched && (
            <span
              data-context-badge=""
              title={t('cmd.context.groupTitle')}
              className="shrink-0 rounded-sm bg-accent/15 px-1 text-3xs font-medium leading-3.5 text-accent"
            >
              {t('cmd.context.badge')}
            </span>
          )}
          <span className="font-mono text-3xs tabular-nums text-ink-3/70">
            {count}
          </span>
        </button>
        <span className="flex shrink-0 items-center gap-0.5 pr-0.5 opacity-0 transition-opacity group-hover/hdr:opacity-100">
          <button
            className="btn-icon h-5 w-5"
            title={t('cmd.panel.groupNewCmdTitle', { group })}
            onClick={() => onNewInGroup(group)}
          >
            <Plus size={11} />
          </button>
          <button
            className="btn-icon h-5 w-5"
            title={t('cmd.panel.groupRenameTitle', { group })}
            onClick={() => onRename(group)}
          >
            <Pencil size={11} />
          </button>
          <button
            className="btn-icon h-5 w-5 text-danger/70 hover:text-danger"
            title={t('cmd.panel.groupDeleteTitle', { group })}
            onClick={() => onDelete(group)}
          >
            <Trash2 size={11} />
          </button>
        </span>
      </div>

      {!isCollapsed && children}
    </div>
  )
}
