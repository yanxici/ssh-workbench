import type * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { Pause, Play, RotateCcw, ScrollText } from 'lucide-react'
import type { SessionLogFile } from '@shared/types'
import { useI18n } from '@/i18n'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useExitTransition } from '@/lib/useExitTransition'
import { cn } from '@/lib/utils'
import { ProgressBar } from '@/components/ui'
import { formatDuration } from './logPlayer/cursor'
import { useLogPlayer } from './logPlayer/useLogPlayer'

/**
 * 会话日志回放器：按录制时间轴把终端输出重放到只读 xterm。
 * 支持 播放/暂停、1x-8x 变速、从头重播；进度条只读展示。
 * 加载与播放逻辑在 ./logPlayer/ 下，这里只负责渲染。
 */
export function LogPlayerDialog({
  log,
  onClose
}: {
  log: SessionLogFile
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  /*
   * 回放器由 {playing && <Suspense>} 条件挂载，onClose 直接清状态就会当场卸载，
   * 遮罩淡出与面板缩回一帧都画不出来。内部先置 closing，退场动画跑完再通知外层卸载。
   */
  const [closing, setClosing] = useState(false)
  const { mounted, exiting } = useExitTransition(!closing)
  const requestClose = useCallback(() => setClosing(true), [])
  useEffect(() => {
    if (!mounted) onClose()
  }, [mounted, onClose])
  // 入弹层栈：回放器常驻在标签页里（不是条件渲染），必须入栈才能抢到 Esc 优先级；退场中立即交出栈顶
  useOverlayEscape(!closing, requestClose)
  const {
    containerRef,
    ready,
    error,
    playing,
    progress,
    elapsed,
    speed,
    duration,
    setSpeed,
    restart,
    togglePlay
  } = useLogPlayer(log.path)

  return (
    <div
      className={cn('modal-overlay items-start justify-center pt-[7vh]', exiting && 'modal-overlay-exit')}
      style={{ zIndex: 'var(--z-dialog)' }}
      onMouseDown={(e) => {
        if (!exiting && e.target === e.currentTarget) requestClose()
      }}
    >
      <div className={cn('modal max-w-4xl', exiting && 'modal-exit')}>
        <div className="modal-header">
          <div className="modal-title flex min-w-0 items-center gap-2">
            <ScrollText size={13} className="shrink-0 text-accent" />
            <span className="truncate font-mono text-2xs">{log.name}</span>
          </div>
          <span className="shrink-0 font-mono text-2xs text-ink-3">
            {formatDuration(elapsed)} / {formatDuration(duration)}
          </span>
        </div>

        <div className="modal-body p-0">
          <div ref={containerRef} className="h-[52vh] w-full bg-app p-2" />
        </div>

        <div className="modal-footer">
          <button
            className="btn"
            title={t('panel.logPlayer.restart')}
            onClick={restart}
            disabled={!ready}
          >
            <RotateCcw size={13} />
          </button>
          <button className="btn btn-primary" onClick={togglePlay} disabled={!ready}>
            {playing ? <Pause size={13} /> : <Play size={13} />}
            {playing ? t('panel.logPlayer.pause') : t('panel.logPlayer.play')}
          </button>

          <ProgressBar className="mx-2 min-w-0 flex-1" value={progress * 100} />

          <select
            className="input h-7 w-[92px] shrink-0 px-1 text-2xs"
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
          >
            {[1, 2, 4, 8].map((s) => (
              <option key={s} value={s}>
                {t('panel.logPlayer.speed', { speed: s })}
              </option>
            ))}
          </select>
          <button className="btn" onClick={requestClose}>
            {t('panel.logPlayer.close')}
          </button>
        </div>

        {error && <div className="border-t border-edge-soft px-4 py-2 text-2xs text-danger">{error}</div>}
      </div>
    </div>
  )
}
