import type * as React from 'react'
import type { TunnelRuntimeInfo } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

export function StatusDot({ runtime }: { runtime?: TunnelRuntimeInfo }): React.JSX.Element {
  const { t } = useI18n()
  const status = runtime?.status ?? 'stopped'
  return (
    <span
      className={cn(
        'h-1.5 w-1.5 shrink-0 rounded-full',
        status === 'active' && 'bg-success',
        status === 'starting' && 'animate-pulse bg-warning',
        status === 'reconnecting' && 'animate-pulse bg-warning',
        status === 'error' && 'bg-danger',
        status === 'stopped' && 'bg-ink-3/40'
      )}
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
