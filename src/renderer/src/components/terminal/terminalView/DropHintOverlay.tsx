import type * as React from 'react'
import { useI18n } from '@/i18n'
import type { DropHint } from './useTerminalDrop'

/**
 * 拖放目标提示条。刻意用纯色 bg-app/[0.88] 而不是 backdrop-filter:
 * 模糊层会让 xterm 的 canvas 每帧重合成，拖拽时肉眼可见地掉帧。
 */
export function DropHintOverlay({ dropHint }: { dropHint: DropHint }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-app/[0.88]">
      <div className="flex max-w-[420px] flex-col items-center gap-1.5 rounded-xl border border-accent/40 bg-panel px-5 py-3 text-center shadow-pop">
        <div className="text-xs font-medium text-ink">
          {t('terminal.drop.overlay.title', { dir: dropHint.dir || '~' })}
        </div>
        <div className="text-2xs text-ink-3">
          {t('terminal.drop.overlay.alt', {
            mode:
              dropHint.action === 'sftp'
                ? t('terminal.dropUploadMode.trzsz')
                : t('terminal.dropUploadMode.sftp')
          })}
        </div>
      </div>
    </div>
  )
}
