import type * as React from 'react'
import { Archive, FolderOpen, Plus, RefreshCw, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { EmptyState } from '@/components/ui'
import { useBackupStore } from '@/stores/backupStore'
import { BackupRow } from './panel/BackupRow'
import { BackupDetailView } from './panel/BackupDetailView'
import { CreateBackupModal } from './panel/CreateBackupModal'

/**
 * 配置备份对比（覆盖主区域）：
 * 备份设备配置文件到本地 → 与设备当前内容逐文件对比（行级 diff）→ 一键还原（自动留 .bak）。
 * 行、详情、diff 窗格与新建弹层拆在 ./panel/ 下，这里只保留外壳。
 */
export function BackupPanel(): React.JSX.Element | null {
  const { t } = useI18n()
  const panelOpen = useBackupStore((s) => s.panelOpen)
  const backups = useBackupStore((s) => s.backups)
  const selectedId = useBackupStore((s) => s.selectedId)
  const loading = useBackupStore((s) => s.loading)

  const close = (): void => useBackupStore.setState({ panelOpen: false })
  // 面板按钮上写着「关闭 (Esc)」，这里必须真的响应 Esc
  useOverlayEscape(panelOpen, close)
  if (!panelOpen) return null

  return (
    <div className="panel-shell fixed inset-x-0 z-(--z-panel) flex flex-col bg-app">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
        <Archive size={14} className="text-accent" />
        <span className="text-xs font-semibold">{t('panel.backup.title')}</span>
        <span className="text-2xs text-ink-3">
          {t('panel.backup.count', { count: backups.length })}
        </span>
        <span className="flex-1" />
        <button className="btn h-7 px-3 text-xs" onClick={() => useBackupStore.getState().setCreateOpen(true)}>
          <Plus size={12} />
          {t('panel.backup.newBackup')}
        </button>
        <button
          className="btn-icon"
          title={t('panel.backup.openDir')}
          onClick={() => void window.api.backups.openDir()}
        >
          <FolderOpen size={14} />
        </button>
        <button
          className="btn-icon"
          title={t('panel.backup.refresh')}
          disabled={loading}
          onClick={() => void useBackupStore.getState().load()}
        >
          <RefreshCw size={14} className={cn(loading && 'animate-spin')} />
        </button>
        <button className="btn-icon" title={t('panel.backup.closeEsc')} onClick={close}>
          <X size={14} />
        </button>
      </div>

      <div className="flex min-h-0 flex-1">
        <div className="scroll-thin w-[280px] shrink-0 overflow-y-auto border-r border-edge bg-panel p-1.5">
          {backups.length === 0 && (
            <div className="px-2 py-4 text-2xs leading-relaxed text-ink-3">
              {t('panel.backup.emptyList')}
            </div>
          )}
          {backups.map((b) => (
            <BackupRow key={b.id} backup={b} selected={b.id === selectedId} />
          ))}
        </div>

        <div className="min-w-0 flex-1">
          {selectedId ? (
            <BackupDetailView />
          ) : (
            <EmptyState
              icon={<Archive size={30} />}
              title={t('panel.backup.emptyDetailTitle')}
              hint={t('panel.backup.emptyDetailHint')}
            />
          )}
        </div>
      </div>

      <CreateBackupModal />
    </div>
  )
}
