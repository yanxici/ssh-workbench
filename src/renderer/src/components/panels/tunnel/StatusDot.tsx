import type * as React from 'react'
import type { TunnelRuntimeInfo } from '@shared/types'
import { useI18n } from '@/i18n'
import { StatusDot as Dot, type StatusTone } from '@/components/ui'

/*
 * 隧道状态点的语义包装：对外签名保持 { runtime }，
 * 内部统一走 ui/StatusDot，避免这一处继续单独维护一套色值 + 呼吸动画。
 */
const TONE: Record<string, StatusTone> = {
  active: 'success',
  starting: 'warning',
  reconnecting: 'warning',
  error: 'danger',
  stopped: 'idle'
}

const PULSE = new Set(['starting', 'reconnecting'])

export function StatusDot({ runtime }: { runtime?: TunnelRuntimeInfo }): React.JSX.Element {
  const { t } = useI18n()
  const status = runtime?.status ?? 'stopped'
  return (
    <Dot
      tone={TONE[status] ?? 'idle'}
      pulse={PULSE.has(status)}
      title={
        status === 'active'
          ? t('panel.tunnel.statusActive')
          : status === 'starting'
            ? t('panel.tunnel.statusStarting')
            : status === 'reconnecting'
              ? t('panel.tunnel.statusReconnecting')
              : status === 'error'
                ? t('panel.tunnel.statusError')
                : t('panel.tunnel.statusStopped')
      }
    />
  )
}
