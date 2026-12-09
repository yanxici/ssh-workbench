import type * as React from 'react'
import { Columns2, Download, Folder, FolderUp, RefreshCw, Upload, X } from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { ShellModeBadge } from '../ShellModeBadge'

/** 会话文件树顶部工具栏：标题、通道角标、上传/下载/刷新/双栏/关闭 */
export function TreeToolbar({
  sessionId,
  title,
  selected,
  loadingLevels,
  onUpload,
  onUploadFolder,
  onDownload,
  onRefresh,
  onOpenTransfer,
  onClose
}: {
  sessionId: string
  title: string
  selected: RemoteFile | null
  loadingLevels: number
  onUpload: () => void
  onUploadFolder: () => void
  onDownload: () => void
  onRefresh: () => void
  onOpenTransfer: () => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-edge-soft pl-2 pr-1">
      <span className="shrink-0 text-2xs font-semibold text-ink-2">{t('files.ui.title')}</span>
      <ShellModeBadge sessionId={sessionId} />
      <span className="min-w-0 flex-1 truncate pl-1 text-2xs text-ink-3" title={title}>
        {title}
      </span>
      <button
        className="btn-icon h-6 w-6"
        title={
          selected?.type === 'directory'
            ? t('files.ui.tree.uploadFileTo', { name: selected.name })
            : t('files.ui.explorer.uploadPickTitle')
        }
        onClick={onUpload}
      >
        <Upload size={12} />
      </button>
      <button
        className="btn-icon h-6 w-6"
        title={
          selected?.type === 'directory'
            ? t('files.ui.tree.uploadFolderTo', { name: selected.name })
            : t('files.ui.explorer.uploadFolderPickTitle')
        }
        onClick={onUploadFolder}
      >
        <FolderUp size={12} />
      </button>
      <button
        className="btn-icon h-6 w-6"
        title={
          selected
            ? t('files.ui.tree.downloadItem', { name: selected.name })
            : t('files.ui.tree.selectFirst')
        }
        disabled={!selected}
        onClick={onDownload}
      >
        <Download size={12} />
      </button>
      <button
        className="btn-icon h-6 w-6"
        title={loadingLevels > 0 ? t('files.ui.refreshing') : t('files.ui.refresh')}
        disabled={loadingLevels > 0}
        onClick={onRefresh}
      >
        <RefreshCw size={12} className={cn(loadingLevels > 0 && 'animate-spin')} />
      </button>
      <button
        className="btn-icon h-6 w-6"
        title={t('files.ui.tree.dualPaneTitle')}
        onClick={onOpenTransfer}
      >
        <Columns2 size={12} />
      </button>
      <button className="btn-icon h-6 w-6" title={t('files.ui.tree.closePanel')} onClick={onClose}>
        <X size={12} />
      </button>
    </div>
  )
}

/** 当前目录路径栏 */
export function TreePathBar({ currentDir }: { currentDir: string | null }): React.JSX.Element {
  return (
    <div
      className="flex h-6 shrink-0 items-center gap-1 border-b border-edge-soft px-2 text-ink-3"
      title={currentDir ?? ''}
    >
      <Folder size={11} className="shrink-0 text-accent/70" />
      {/*
       * rtl + bdi：路径过长时省略号出现在左侧，保留末级目录可见
       */}
      <span className="selectable min-w-0 flex-1 truncate text-left font-mono text-3xs" dir="rtl">
        <bdi>{currentDir ?? '—'}</bdi>
      </span>
    </div>
  )
}
