import type * as React from 'react'
import { useCallback, useEffect, useRef, useState, type DragEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { Pencil, Pin } from 'lucide-react'
import type { Command } from '@shared/types'
import { cn } from '@/lib/utils'
import { accentClass, accentTone } from '@/lib/commandWall'
import { commandPreviewText, nonEmptySteps } from '@/lib/commandMacro'
import { useI18n } from '@/i18n'
import { Highlight } from './Highlight'
import { CommandCardTip } from './CommandCardTip'

/**
 * 悬停满这么久才弹浮层。
 * 命令墙是密集网格，鼠标从栏外划向终端时会扫过一排卡片；不加延迟每张都闪一下浮层，
 * 既晃眼又会盖住终端。300ms 足够滤掉「路过」，又不至于让「停下来辨认」感到迟钝。
 */
const TIP_DELAY_MS = 300

/**
 * 命令墙里的一张卡片。
 *
 * 与旧实现（内联在 CommandPanel 的 map 里）的区别：
 *   - 卡内不再显示命令行，也不常驻图标方块：名字占满整张卡宽，
 *     最多两行（line-clamp-2），固定 40px 高 —— 行是齐的，扫视时不会忽高忽低。
 *   - 辨识信息挪到左侧 2px 色条（需确认 / 收藏 / 有变量，见 accentTone），
 *     以及悬停浮层（全名 + 完整命令 + 使用次数；悬停满 TIP_DELAY_MS 才出现）。
 *   - 搜索只命中命令文本时，临时在底部补一行 10px 命令片段并高亮命中字，
 *     否则「搜到了却看不出为什么」。
 */
export function CommandCard({
  command: c,
  pinned,
  contextMatched = false,
  active,
  hit,
  showCommandLine,
  dragging,
  dropTarget,
  onActivate,
  onEdit,
  onTogglePin,
  onContextMenu,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd
}: {
  command: Command
  pinned: boolean
  contextMatched?: boolean
  active: boolean
  hit?: { nameIndices: number[]; cmdIndices: number[] }
  /** 搜索命中命令文本时展开那一行说明 */
  showCommandLine: boolean
  dragging: boolean
  dropTarget: boolean
  onActivate: (e: MouseEvent) => void
  onEdit: () => void
  onTogglePin: () => void
  onContextMenu: (e: MouseEvent) => void
  onDragStart: (e: DragEvent<HTMLButtonElement>) => void
  onDragOver: (e: DragEvent<HTMLButtonElement>) => void
  onDragLeave: () => void
  onDrop: (e: DragEvent<HTMLButtonElement>) => void
  onDragEnd: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const tone = accentTone(c, pinned)
  const macroSteps = nonEmptySteps(c.steps)
  const isMacro = macroSteps.length > 0
  const previewText = commandPreviewText(c)
  const [anchor, setAnchor] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const timerRef = useRef<number | null>(null)
  /** 等待/显示期间挂在 window 上的中止监听；null = 当前没挂 */
  const unbindRef = useRef<(() => void) | null>(null)

  /** 只停定时器、摘监听，不碰 state —— 卸载清理时用，避免对已卸载组件 setState */
  const cancelTip = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    unbindRef.current?.()
    unbindRef.current = null
  }, [])

  const hideTip = useCallback(() => {
    cancelTip()
    setAnchor(null)
  }, [cancelTip])

  const scheduleTip = (): void => {
    // 先清旧的：mouseenter 重复到达（如脚本派发、重入）时不能叠出两个定时器或两套监听
    hideTip()
    /*
     * 等待期和显示期都要监听这些事件：
     *   - scroll（捕获阶段，滚动容器的 scroll 不冒泡）：只认卡片自身祖先容器或 document/window
     *     的滚动；忽略终端区（.xterm-viewport 日志刷屏）等无关兄弟容器的滚动，避免看命令时被误杀。
     *   - resize：窗口/栏宽变化会让锚点失效。
     *   - blur：Alt+Tab 切走时不会触发 mouseleave，浮层会残留在窗口上。
     */
    const onAbort = (): void => hideTip()
    const onScroll = (e: Event): void => {
      const el = btnRef.current
      const target = e.target
      if (!el || target === window || target === document || (target instanceof Node && target.contains(el))) {
        hideTip()
      }
    }
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('resize', onAbort)
    window.addEventListener('blur', onAbort)
    unbindRef.current = () => {
      window.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('resize', onAbort)
      window.removeEventListener('blur', onAbort)
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      const el = btnRef.current
      // 到点时再量：等待期间布局可能已变（栏宽拖动、列表重排），进场时的坐标不可信
      const r = el && el.isConnected ? el.getBoundingClientRect() : null
      // 任一维度为 0 = 所在面板被 display:none 隐藏或折叠成 0 宽，不弹孤儿浮层
      if (!r || r.width === 0 || r.height === 0) {
        hideTip()
        return
      }
      setAnchor({ x: r.left, y: r.top, w: r.width, h: r.height })
    }, TIP_DELAY_MS)
  }

  // 卸载（筛选/删除/切面板）时定时器和 window 监听必须一起摘掉，否则到点后对已卸载组件 setState
  useEffect(() => cancelTip, [cancelTip])

  // 兜底：本卡进入拖拽态时收起（onDragStart 已收，这里防父组件从别处置 dragging），避免浮层挡住落点
  useEffect(() => {
    if (dragging) hideTip()
  }, [dragging, hideTip])

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        draggable
        data-cmd-id={c.id}
        data-tone={tone}
        data-context-matched={contextMatched ? 'true' : undefined}
        data-active={active}
        onClick={(e) => {
          hideTip()
          onActivate(e)
        }}
        onContextMenu={(e) => {
          // 右键菜单与浮层同在卡片下方，会互相遮挡；菜单优先
          hideTip()
          onContextMenu(e)
        }}
        onMouseEnter={() => {
          if (!dragging) scheduleTip()
        }}
        onMouseLeave={hideTip}
        // 任意键按下（左键准备点击/拖拽、中键、右键）都表示用户已进入操作而非辨认，收起并取消待弹
        onMouseDown={hideTip}
        onDragStart={(e) => {
          hideTip()
          onDragStart(e)
        }}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onDragEnd={onDragEnd}
        className={cn(
          /*
           * 固定 40px 高：旧卡片是「图标行 + 命令行」上下两段，高 47~51px 且随名字长短跳动。
           * 两行 11px/1.3 的名字刚好 29px，加内边距 10 和边框 2 = 41，取整 40。
           */
          'group relative flex h-10 min-w-0 flex-col items-stretch justify-center overflow-hidden rounded-md border border-l-2 px-2 py-1 text-left motion-lift motion-in',
          accentClass(tone),
          active
            ? 'border-accent/55 border-l-accent bg-select'
            : 'border-edge/85 bg-raised shadow-card hover:border-accent/40 hover:bg-app',
          dropTarget && 'border-accent/60',
          dragging && 'opacity-40'
        )}
      >
        {/*
         * 名字容器必须 min-w-0 + w-full：button 的 UA 样式是 align-items:flex-start，
         * 交叉轴上子项宽度由内容决定，少了 width 基准 line-clamp 的 overflow 不参与收缩，
         * 长名字会把卡片撑出边界（旧实现踩过：129 张里 92 张中招）。
         */}
        <span className="cmd-title-balance line-clamp-2 w-full min-w-0 wrap-break-word text-2xs font-medium leading-[1.3] text-ink">
          <Highlight text={c.name} indices={hit?.nameIndices ?? []} />
        </span>

        {showCommandLine && (
          <span className="mt-0.5 w-full min-w-0 truncate font-mono text-3xs leading-none text-ink-3">
            <Highlight text={previewText} indices={hit?.cmdIndices ?? []} />
          </span>
        )}

        {(contextMatched || isMacro) && (
          <span className="pointer-events-none absolute right-1 top-0.5 flex items-center gap-0.5 transition-opacity duration-fast group-hover:opacity-0">
            {isMacro && (
              <span
                data-macro-badge=""
                className="rounded-sm bg-warning/15 px-1 text-3xs font-medium leading-3.5 text-warning"
              >
                {t('cmd.macro.badge', { count: macroSteps.length })}
              </span>
            )}
            {contextMatched && (
              <span
                data-context-badge=""
                className="rounded-sm bg-accent/15 px-1 text-3xs font-medium leading-3.5 text-accent"
              >
                {t('cmd.context.badge')}
              </span>
            )}
          </span>
        )}

        {/*
         * 悬停操作槽：收藏 / 编辑。
         * 平时完全不可见，不占名字宽度（旧实现用 pr-6 常驻预留 24px）。
         * 两个动作都 stopPropagation，否则点收藏会顺带执行命令。
         */}
        <span className="pointer-events-none absolute right-0.5 top-0.5 flex items-center gap-px opacity-0 transition-opacity duration-fast group-hover:pointer-events-auto group-hover:opacity-100">
          <span
            role="button"
            tabIndex={-1}
            className={cn(
              'flex h-[16px] w-[16px] items-center justify-center rounded-sm bg-app/85 text-ink-3 hover:text-warning',
              pinned && 'text-warning'
            )}
            title={pinned ? t('cmd.card.unpin') : t('cmd.card.pin')}
            onClick={(e) => {
              e.stopPropagation()
              onTogglePin()
            }}
          >
            <Pin size={9} />
          </span>
          <span
            role="button"
            tabIndex={-1}
            className="flex h-[16px] w-[16px] items-center justify-center rounded-sm bg-app/85 text-ink-3 hover:text-ink"
            title={t('cmd.card.edit')}
            onClick={(e) => {
              e.stopPropagation()
              onEdit()
            }}
          >
            <Pencil size={9} />
          </span>
        </span>
      </button>

      {/*
       * 浮层挂到 body：<button> 里塞 <div> 是非法嵌套，且卡片 overflow-hidden 会裁掉它。
       * portal 出来的节点不参与卡片的层叠与裁剪，所以滚动/缩放/失焦时要主动收起（见 scheduleTip），
       * 不能指望 hover 结束自然消失。
       */}
      {anchor &&
        createPortal(
          <CommandCardTip
            anchor={anchor}
            name={c.name}
            command={previewText}
            macroStepCount={isMacro ? macroSteps.length : undefined}
            useCount={c.useCount}
            envs={c.envs}
          />,
          document.body
        )}
    </>
  )
}
