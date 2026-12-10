import type * as React from 'react'
import { Plug } from 'lucide-react'
import type { Connection } from '@shared/types'
import { connectionAddress } from '@shared/serialDisplay'
import { useI18n } from '@/i18n'
import { cn, formatRelativeTime } from '@/lib/utils'
import { CONN_MIME } from './constants'
import type { SidebarState } from './useSidebarState'

/** 单条连接行：多选 / 连选 / 拖拽 / 键盘打开与删除 / 右键 */
export function ConnectionRow({
  s,
  c,
  idx,
  visible
}: {
  s: SidebarState
  c: Connection
  idx: number
  /** 本组当前可见的连接，Shift 连选按这份顺序取区间 */
  visible: Connection[]
}): React.JSX.Element {
  const { t } = useI18n()
  const { selectedIds, setSelectedIds, anchorId, openConnection } = s
  const live = s.sessionByConn.get(c.id)
  const active = selectedIds.has(c.id)
  /*
   * 「最近使用」只对七天内用过的连接显示。
   * 原来每行都印一个相对时间（`3 天前` / `2 个月前`），
   * 2929 行里 2900 行都是几个月前的同一个灰字 —— 它不再是信息，
   * 而是一层均匀的噪点，把真正需要区分的名字/主机压了下去。
   */
  const recent =
    c.lastUsedAt !== undefined && Date.now() - c.lastUsedAt < 7 * 24 * 3600 * 1000
  return (
    <div
      data-conn-id={c.id}
      tabIndex={0}
      role="button"
      className={cn(
        s.tokensOn
          ? 'conn-row-token group relative cursor-default rounded-md py-1 pl-2 pr-1'
          : 'conn-row-cv group relative cursor-default rounded-md py-1.5 pl-2 pr-1 transition-colors duration-150',
        /*
         * conn-hint：hover 时左侧淡入 2px 品牌条（样式见 index.css）。
         * 用伪元素绝对定位，不占布局 —— 列表是虚拟行，多 1px 就会溢出。
         */
        'conn-hint focus-visible:bg-hover focus-visible:outline-hidden',
        /*
         * 选中态刻意做得很轻：只留一层浅描边 + 左侧细色条。
         * 整块 bg-select 太抢眼，扫视列表时会被一块亮色一直牵着走，
         * 而用户点选只是为了右键或拖拽，不需要那么强的视觉回报。
         */
        active
          ? 'bg-select/35 ring-1 ring-inset ring-edge'
          : 'hover:bg-hover'
      )}
      draggable
      onDragStart={(e) => {
        // 拖未选中的行 = 只拖这一条；拖已选中的行 = 拖整个选择集
        const ids = selectedIds.has(c.id) ? [...selectedIds] : [c.id]
        e.dataTransfer.setData(CONN_MIME, JSON.stringify(ids))
        e.dataTransfer.effectAllowed = 'move'
      }}
      onClick={(e) => {
        /*
         * Shift 连选需要「当前可见顺序」，这里按本组 visible 取；
         * 跨组连选没有明确语义，不做。
         */
        if (e.shiftKey && anchorId.current) {
          const ids = visible.map((x) => x.id)
          const a = ids.indexOf(anchorId.current)
          const b = idx
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a < b ? [a, b] : [b, a]
            setSelectedIds(new Set(ids.slice(lo, hi + 1)))
            return
          }
        }
        if (e.ctrlKey || e.metaKey) {
          setSelectedIds((prev) => {
            const next = new Set(prev)
            if (next.has(c.id)) next.delete(c.id)
            else next.add(c.id)
            return next
          })
          anchorId.current = c.id
          return
        }
        /*
         * 普通单击：清掉多选，但**不**把这一条高亮成选中态。
         * 用户反馈「选中就变亮、上面还多一条操作栏」很干扰视线；
         * 双击才是打开连接，单击高亮没有实际用途。
         * 锚点仍要记，否则 Shift 连选没有起点。
         */
        if (selectedIds.size > 0) setSelectedIds(new Set())
        anchorId.current = c.id
      }}
      onDoubleClick={() => openConnection(c)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') openConnection(c)
        if (e.key === 'Delete') {
          /*
           * 焦点行不在选中集时，把它当作删除目标。
           * 单击不会选中（见上面的注释：高亮很干扰视线），
           * 所以 Tab 到某一行直接按 Delete 时 selectedIds 是空的，
           * 原来会弹出「删除选中的 0 条连接」—— 用户以为要删这行，
           * 确认后什么都没发生。
           * 有选中集时沿用选中集（删除多选是明确意图）。
           */
          if (!selectedIds.has(c.id)) {
            setSelectedIds(new Set([c.id]))
            anchorId.current = c.id
          }
          s.setPendingBatchDelete(true)
        }
      }}
      onContextMenu={(e) => {
        // 右键未选中的行时先把它选中，避免「右键A删了B」
        if (!selectedIds.has(c.id)) {
          setSelectedIds(new Set([c.id]))
          anchorId.current = c.id
        }
        s.openMenu(e, c)
      }}
    >
      <div className="flex items-center gap-2">
        {/*
         * 色标只在用户真的设过颜色时出现。
         * 之前没设颜色也画一条 --c-edge 的灰竖线「保持左缘对齐」，
         * 结果几千行浅灰短横在左缘排成一道虚线，比不画还乱。
         * 对齐改由下面的固定宽度占位保证 —— 占位不留背景色。
         */}
        <span className="flex h-4 w-[3px] shrink-0 items-center justify-center">
          {c.color && (
            <span
              className="h-4 w-full rounded-full"
              style={{ background: c.color }}
            />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-xs font-medium text-ink">{c.name}</span>
            {c.kind === 'serial' && (
              <span className="shrink-0 rounded-sm bg-chrome px-1 font-mono text-3xs leading-4 text-ink-3">
                COM
              </span>
            )}
            {live && (
              <span
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  live.status === 'connected' && 'bg-success',
                  live.status === 'connecting' && 'bg-warning animate-pulse-soft',
                  live.status === 'error' && 'bg-danger',
                  live.status === 'disconnected' && 'bg-ink-3'
                )}
              />
            )}
            <span className="flex-1" />
            {recent && (
              <span className="shrink-0 text-3xs tabular-nums text-ink-3/60">
                {formatRelativeTime(c.lastUsedAt)}
              </span>
            )}
          </div>

          {
            /* 主机信息：等宽字体，单行省略，悬停看完整地址 */
          }
          <div
            className="mt-0.5 truncate font-mono text-2xs text-ink-3"
            title={connectionAddress(c)}
          >
            {connectionAddress(c)}
          </div>

          {c.tags.length > 0 && (
            <div className="mt-1 flex gap-1">
              {c.tags.slice(0, 2).map((t) => (
                <span
                  key={t}
                  className="max-w-[76px] truncate rounded-sm border border-edge-soft px-1 text-3xs leading-4 text-ink-3"
                >
                  {t}
                </span>
              ))}
              {c.tags.length > 2 && (
                <span className="text-3xs leading-4 text-ink-3/70">
                  +{c.tags.length - 2}
                </span>
              )}
            </div>
          )}
        </div>

        {/*
         * 打开按钮用绝对定位悬浮在行右缘，而不是当作 flex 子项。
         * 作为子项时它即使 opacity-0 也照样占 24px，长设备名
         * （`RTU-消毒仓-3号-2024改`）会被无谓地截短 24px。
         */}
        <button
          className="btn-icon absolute right-1 top-1/2 h-6 w-6 -translate-y-1/2 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
          title={t('conn.ui.sidebar.openConn')}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation()
            openConnection(c)
          }}
        >
          <Plug size={13} />
        </button>
      </div>
    </div>
  )
}
