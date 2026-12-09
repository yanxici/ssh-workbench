import type * as React from 'react'
import type { TunnelConfig, TunnelRuntimeInfo } from '@shared/types'
import { useI18n } from '@/i18n'
import { ConfirmDialog } from '@/components/ui'
import { useTunnelStore } from '@/stores/tunnelStore'
import { isTunnelRunning } from './helpers'

/** 删除确认：运行中的隧道先停再删，避免后端残留监听 */
export function DeleteTunnelDialog({
  pending,
  runtimes,
  onClose
}: {
  pending: TunnelConfig | null
  runtimes: Record<string, TunnelRuntimeInfo>
  onClose: () => void
}): React.JSX.Element {
  const { t: tr } = useI18n()
  return (
    <ConfirmDialog
      open={pending !== null}
      title={tr('panel.tunnel.deleteTitle')}
      danger
      confirmText={tr('panel.tunnel.deleteConfirm')}
      message={
        <>
          {tr('panel.tunnel.deletePrefix')}
          <span className="font-medium text-ink">
            {tr('panel.tunnel.deleteQuoted', { name: pending?.name ?? '' })}
          </span>
          {tr('panel.tunnel.deleteSuffix')}
          {pending && runtimes[pending.id]?.status === 'active' && (
            <div className="mt-1 text-2xs text-warning">
              {tr('panel.tunnel.deleteRunningWarn')}
            </div>
          )}
        </>
      }
      onCancel={onClose}
      onConfirm={() => {
        const t = pending
        onClose()
        if (!t) return
        const stopFirst = (): Promise<void> =>
          isTunnelRunning(runtimes[t.id])
            ? useTunnelStore.getState().stop(t.id)
            : Promise.resolve()
        void stopFirst().then(() => useTunnelStore.getState().remove(t.id))
      }}
    />
  )
}
