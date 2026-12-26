import type * as React from 'react'
import { useLayoutEffect, useRef, useState } from 'react'
import type { ConnKind } from '@shared/types'
import { envLabel, normalizeEnvs } from '@shared/commandEnv'
import { useI18n } from '@/i18n'

/** 超过该行数或字符数的长命令不在悬停浮层里铺开全文，改显示单行提示，避免浮层盖住半个窗口 */
const LONG_COMMAND_MAX_LINES = 3
const LONG_COMMAND_MAX_CHARS = 180

/**
 * 命令卡片的悬停浮层。
 *
 * 为什么不用原生 title：
 *   1. 原生提示有 ~1 秒延迟且不可调，而这里是「逐个悬停辨认」的高频动作；
 *      延迟改由 CommandCard 控制（300ms，滤掉鼠标路过），本组件只管渲染与定位；
 *   2. 原生提示不能排版 —— 命令是全角混排的长串，需要等宽字体 + 自动换行；
 *   3. 原生提示不能高亮搜索命中的字符段。
 *
 * 定位策略同 ContextMenu：先离屏（-9999）挂载并量到真实尺寸，再按锚点向内翻转，
 * 避免贴边时被窗口裁掉。用 layout effect 在绘制前完成测量，避免首帧落到屏外多空一帧。
 * 不改变任何全局状态，anchor 置空即卸载。
 */
export function CommandCardTip({
  anchor,
  name,
  command,
  macroStepCount,
  useCount,
  envs
}: {
  /** 卡片在屏幕坐标系里的矩形；null = 不显示 */
  anchor: { x: number; y: number; w: number; h: number } | null
  name: string
  command: string
  /** 仅配置了 steps 的真宏传入步骤数，在浮层标题旁展示「宏·N步」 */
  macroStepCount?: number
  useCount: number
  /** 适用环境；缺省 = 两者都适用，此时不显示这一行，避免满屏都是「全部环境」 */
  envs?: ConnKind[]
}): React.JSX.Element | null {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)

  useLayoutEffect(() => {
    if (!anchor) {
      setPos(null)
      return
    }
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const pad = 8
    const gap = 6
    // 默认贴在卡片下方；下方放不下就翻到上方
    let x = anchor.x
    let y = anchor.y + anchor.h + gap
    if (y + rect.height > window.innerHeight - pad) {
      const above = anchor.y - rect.height - gap
      y = above >= pad ? above : Math.max(pad, window.innerHeight - rect.height - pad)
    }
    if (x + rect.width > window.innerWidth - pad) x = Math.max(pad, window.innerWidth - rect.width - pad)
    setPos({ x, y })
  }, [anchor])

  if (!anchor) return null

  const lineCount = command.split(/\r?\n/).length
  const isLongCommand = lineCount > LONG_COMMAND_MAX_LINES || command.length > LONG_COMMAND_MAX_CHARS

  return (
    <div
      ref={ref}
      role="tooltip"
      className="pointer-events-none fixed z-(--z-tip) max-w-[460px] rounded-md border border-edge bg-app px-2.5 py-1.5 shadow-pop"
      style={{ left: pos?.x ?? -9999, top: pos?.y ?? -9999 }}
    >
      {/*
       * 名称单独一个块 + 命令单独一个块。
       * 短命令用 break-all 完整预览；多行/超长脚本改为单行提示，避免浮层撑满半屏遮挡终端。
       */}
      <div className="flex items-center gap-1.5 text-xs font-medium leading-snug text-ink">
        <span>{name}</span>
        {macroStepCount && macroStepCount > 0 ? (
          <span
            data-macro-badge=""
            className="shrink-0 rounded-sm bg-warning/15 px-1 text-3xs font-medium leading-3.5 text-warning"
          >
            {t('cmd.macro.badge', { count: macroStepCount })}
          </span>
        ) : null}
      </div>
      {isLongCommand ? (
        <div className="mt-1 text-3xs italic text-ink-3">
          {lineCount > 1
            ? t('command.tip.longMultiline', { lines: lineCount })
            : t('command.tip.longSingleline', { chars: command.length })}
        </div>
      ) : (
        <div className="mt-1 selectable whitespace-pre-wrap break-all font-mono text-3xs leading-relaxed text-ink-2">
          {command}
        </div>
      )}
      <div className="mt-1 text-3xs text-ink-3">
        {useCount > 0 ? t('cmd.tip.usedCount', { count: useCount }) : t('cmd.tip.neverUsed')}
        <span className="mx-1 text-ink-3/50">·</span>
        {t('cmd.tip.actions')}
        {/*
         * 只在「限定了环境」时补一句：默认命令两者都适用，
         * 给每条都标「全部环境」等于给每条都加噪音。
         */}
        {normalizeEnvs(envs) && (
          <>
            <span className="mx-1 text-ink-3/50">·</span>
            {envLabel(envs)}
          </>
        )}
      </div>
    </div>
  )
}
