import type * as React from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { Connection } from '@shared/types'
import { useToastStore } from '@/stores/toastStore'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { CONN_MIME, LARGE_GROUP, PAGE_SIZE } from './constants'
import { ConnectionRow } from './ConnectionRow'
import type { SidebarState } from './useSidebarState'

/** 单个分组：拖放目标（连接归组 / 分组排序）+ sticky 分组头 + 分页渲染的连接行 */
export function GroupSection({
  s,
  group,
  items
}: {
  s: SidebarState
  group: string
  items: Connection[]
}): React.JSX.Element {
  const { t } = useI18n()
  const { draggingGroup, setDraggingGroup, onlyGroup, groupColors, displayGroup } = s
  const searching = s.trimmedSearch.length > 0
  /*
   * 搜索有命中时临时自动展开被折叠的分组，让命中结果直接可见；
   * 清空搜索后退回 collapsed[group] 恢复用户的原折叠偏好。
   * 非搜索态下，用户手动折叠过就听用户的；没动过时超长分组默认收起。
   */
  const isCollapsed = searching
    ? s.searchFolded[group] === true
    : s.collapsed[group] !== undefined
      ? s.collapsed[group]
      : items.length > LARGE_GROUP
  /*
   * 搜索态同样分页。
   * 旧实现 searching ? items : items.slice(0, limit) 会把命中的
   * 上千条一次性铺出来 —— 输个 a 就能让侧栏卡住。
   */
  const limit = s.shown[group] ?? PAGE_SIZE
  const visible = items.slice(0, limit)
  const rest = items.length - visible.length

  return (
    <div
      className="mb-1"
      onDragOver={(e) => {
        const isConn = e.dataTransfer.types.includes(CONN_MIME)
        if (!draggingGroup && !isConn) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
      }}
      onDrop={(e) => {
        const raw = e.dataTransfer.getData(CONN_MIME)
        if (raw) {
          // 连接拖进分组：批量移动，这是最符合直觉的归组方式
          e.preventDefault()
          e.stopPropagation()
          // JSON.parse 返回 any：先当 unknown，再逐项校验成 string[]
          let parsed: unknown
          try {
            parsed = JSON.parse(raw)
          } catch {
            return
          }
          if (!Array.isArray(parsed) || parsed.length === 0) return
          const ids: string[] = parsed.filter((x): x is string => typeof x === 'string')
          if (ids.length === 0) return
          void s.moveToGroup(ids, group).then((n) => {
            if (n > 0) {
              useToastStore.getState().push({
                kind: 'success',
                title: t('conn.ui.sidebar.movedMany', {
                  count: n,
                  group: displayGroup(group)
                })
              })
              s.setSelectedIds(new Set())
            }
          })
          return
        }
        if (!draggingGroup) return
        e.preventDefault()
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
        // 落在分组下半区就是「放在这个分组之后」
        const after = e.clientY > rect.top + Math.min(rect.height, 24) / 2
        s.dropGroup(draggingGroup, group, after)
        setDraggingGroup(null)
      }}
    >
      {
        /* 分组头做成 sticky：几千条连接往下滚时，永远知道自己在哪个组 */
      }
      <button
        className={cn(
          'group/gh sticky top-0 z-10 flex w-full cursor-default items-center gap-1 rounded-md bg-panel px-1.5 py-1 text-2xs font-semibold text-ink-3 transition-colors hover:text-ink-2',
          draggingGroup === group && 'opacity-40',
          onlyGroup === group && 'bg-accent/10 text-ink ring-1 ring-inset ring-accent/25'
        )}
        draggable
        title={t('conn.ui.sidebar.groupHeaderTitle', {
          dblOff: onlyGroup === group ? t('conn.ui.sidebar.groupHeaderDblOff') : ''
        })}
        onClick={() => {
          if (searching) {
            s.setSearchFolded((prev) => ({ ...prev, [group]: !isCollapsed }))
          } else {
            s.toggleGroup(group, isCollapsed)
          }
        }}
        onDoubleClick={() => s.setOnlyGroup(onlyGroup === group ? null : group)}
        onDragStart={(e) => {
          setDraggingGroup(group)
          e.dataTransfer.effectAllowed = 'move'
        }}
        onDragEnd={() => setDraggingGroup(null)}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          s.groupMenu.openMenu(e, group)
        }}
      >
        {groupColors?.[group] && (
          <span
            className="h-3 w-[3px] shrink-0 rounded-full"
            style={{ background: groupColors[group] }}
          />
        )}
        {
          /* 同一个图标旋转 90°，不进 180° 的另一个图标：互切没有中间态，看起来是跳变 */
        }
        <ChevronRight
          size={11}
          className={cn('chev-rot shrink-0', !isCollapsed && 'rotate-90')}
        />
        <span className="truncate">{displayGroup(group)}</span>
        <span className="font-mono font-normal text-ink-3/60">{items.length}</span>
        <span className="flex-1" />
        {onlyGroup === group ? (
          <span className="shrink-0 rounded-sm bg-accent/15 px-1 py-px text-3xs font-medium text-accent">
            {t('conn.onlyGroup.badge')}
          </span>
        ) : (
          <span className="shrink-0 text-3xs font-normal text-ink-3/70 opacity-0 transition-opacity group-hover/gh:opacity-100">
            {t('conn.onlyGroup.dblHint')}
          </span>
        )}
      </button>

      {!isCollapsed &&
        visible.map((c, idx) => (
          <ConnectionRow key={c.id} s={s} c={c} idx={idx} visible={visible} />
        ))}

      {
        /* 分页尾巴：一次只铺 60 条，剩下的一次点一下补一屏 */
      }
      {!isCollapsed && rest > 0 && (
        <button
          className="mb-1 mt-0.5 flex w-full items-center justify-center gap-1 rounded-md border border-dashed border-edge-soft py-1 text-2xs text-ink-3 transition-colors hover:border-edge hover:bg-hover hover:text-ink-2"
          onClick={() =>
            s.setShown((prev) => ({ ...prev, [group]: (prev[group] ?? PAGE_SIZE) + PAGE_SIZE * 2 }))
          }
        >
          <ChevronDown size={11} />
          {t('conn.ui.sidebar.showMore', { rest })}
        </button>
      )}
    </div>
  )
}
