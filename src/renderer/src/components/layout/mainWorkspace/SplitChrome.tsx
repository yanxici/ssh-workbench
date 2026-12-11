import type * as React from 'react'
import type { PaneDivider } from '@/lib/paneTree'
import { useSplitStore } from '@/stores/splitStore'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'

/* ------------------------------------------------------------------ *
 *  分隔条
 * ------------------------------------------------------------------ */

/**
 * 分屏分隔条。
 *
 * 拖拽时只写内存里的 ratio（splitStore.setSplitRatio 不落盘），
 * 松手才 setDragging(false) 触发一次 fit + 一次落盘。
 * 拖拽期间 TerminalView 的 fit 被 draggingSplit 旁路掉 —— 否则每帧重排整屏，
 * 画面抖得没法看（这一条踩过）。
 */
export function SplitDivider({
  divider,
  ownerId,
  containerRef
}: {
  divider: PaneDivider
  ownerId: string
  containerRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const { t } = useI18n()
  const row = divider.dir === 'row'

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    e.preventDefault()
    const el = containerRef.current
    if (!el) return
    const box = el.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return

    const store = useSplitStore.getState()
    store.setDragging(true)
    const basePct = row ? divider.splitRect.x : divider.splitRect.y
    const spanPct = row ? divider.splitRect.w : divider.splitRect.h

    const move = (ev: PointerEvent): void => {
      /*
       * 换算必须用**该 split 自己的矩形**，不能用整个容器：
       * 嵌套时分隔条只管其中一小块，按容器换算会把指针位移放大一倍，
       * 拖起来像「飞出去」。
       */
      const pct = ((row ? ev.clientX - box.left : ev.clientY - box.top) / (row ? box.width : box.height)) * 100
      const ratio = spanPct > 0 ? (pct - basePct) / spanPct : 0.5
      store.setSplitRatio(ownerId, divider.id, ratio)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      // 松手：解除旁路 + refitTick+1 + 落盘
      useSplitStore.getState().setDragging(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  return (
    <div
      role="separator"
      aria-orientation={row ? 'vertical' : 'horizontal'}
      aria-label={t('common.workspace.splitDivider')}
      className={cn(
        'group/sd absolute z-20',
        row ? 'w-[6px] cursor-col-resize' : 'h-[6px] cursor-row-resize'
      )}
      style={{
        // 热区 6px 盖在分割线上，用负偏移让视觉中线对齐计算出的边界
        left: `${divider.rect.x}%`,
        top: `${divider.rect.y}%`,
        width: row ? 6 : `${divider.rect.w}%`,
        height: row ? `${divider.rect.h}%` : 6,
        marginLeft: row ? -3 : 0,
        marginTop: row ? 0 : -3
      }}
      onPointerDown={onPointerDown}
    >
      <span
        className={cn(
          'pointer-events-none absolute bg-edge transition-colors duration-fast group-hover/sd:bg-accent/70',
          row
            ? 'inset-y-0 left-1/2 w-px -translate-x-1/2'
            : 'inset-x-0 top-1/2 h-px -translate-y-1/2'
        )}
      />
    </div>
  )
}

/* ------------------------------------------------------------------ *
 *  同步输入条
 * ------------------------------------------------------------------ */

/**
 * 同步输入条只在多窗格时出现，且只占一条 28px —— 单窗格标签什么都不多。
 *
 * 开启态必须足够刺眼：之后在这屏里敲的每一个字都会进到所有已连接的窗格，
 * 包括那台正在跑 rm -rf 的机器。一条安静的灰色小开关不够，用琥珀色整条铺满
 * 再加一个实心点，扫一眼就知道自己在「同时指挥多台」。
 */
export function SyncBar({ ownerId, syncOn }: { ownerId: string; syncOn: boolean }): React.JSX.Element {
  const { t } = useI18n()
  const toggleSync = useSplitStore((s) => s.toggleSync)
  return (
    <div
      className={cn(
        'z-(--z-panel) flex h-7 shrink-0 items-center gap-2 border-b px-2.5',
        syncOn
          ? 'border-warning/50 bg-warning/15 text-warning'
          : 'border-edge-soft bg-panel/80 text-ink-3'
      )}
    >
      <button
        type="button"
        onClick={() => toggleSync(ownerId)}
        title={syncOn ? t('workspace.sync.on') : t('workspace.sync.off')}
        className={cn(
          'flex h-5 shrink-0 items-center gap-1 rounded-sm border px-1.5 text-2xs transition-colors duration-fast',
          syncOn
            ? 'border-warning/60 bg-warning/20 text-warning hover:bg-warning/30'
            : 'border-edge bg-raised text-ink-3 hover:text-ink-2'
        )}
      >
        <span
          className={cn('h-1.5 w-1.5 rounded-full', syncOn ? 'bg-warning' : 'bg-ink-3/60')}
        />
        {syncOn ? t('workspace.sync.active') : t('workspace.sync.label')}
      </button>
      <span className="min-w-0 flex-1 truncate text-2xs">
        {syncOn ? t('workspace.sync.on') : t('workspace.sync.off')}
      </span>
    </div>
  )
}
