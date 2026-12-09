import type * as React from 'react'
import { FolderTree, FolderUp, Link2, Link2Off, Plus, RefreshCw, Upload } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { ShellModeBadge } from '../ShellModeBadge'

/**
 * 头部：与其它 5 个侧栏面板共用 panel-head。
 * 原来这里是「Tab 行 + 工具栏」两行自造头，比 HistoryPanel /
 * CommandPanel 等高出 4px，切面板时内容整体上下跳 —— 现在统一成
 * panel-head(32) + panel-toolbar，剩下的横向空间还给了会话名。
 */
export function ExplorerHeader({
  sessionId,
  sessionTitle,
  showActions,
  follow,
  loading,
  currentDir,
  onToggleFollow,
  onRefresh,
  onUpload,
  onUploadFolder,
  onMkdir
}: {
  sessionId: string | null
  sessionTitle: string
  /** 「传输」栏里不显示文件操作按钮组 */
  showActions: boolean
  follow: boolean
  loading: boolean
  currentDir: string
  onToggleFollow: () => void
  onRefresh: () => void
  onUpload: () => void
  onUploadFolder: () => void
  onMkdir: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="panel-head">
      <FolderTree size={13} className="shrink-0 text-ink-3" />
      <span className="panel-title">{t('files.ui.title')}</span>
      <ShellModeBadge sessionId={sessionId} />
      <span
        className="min-w-0 flex-1 truncate text-right font-mono text-3xs text-ink-3"
        title={sessionTitle}
      >
        {sessionTitle}
      </span>
      {/*
       * 文件操作按钮组只在「工作区 / 文件系统」两栏出现：
       * 「传输」栏里没有当前目录可刷新、可上传，摆着一排点了会作用到
       * 上一个目录的按钮比没有更糟。
       */}
      {showActions && (
        <>
          <button
            className="btn-icon h-6 w-6"
            title={follow ? t('files.ui.explorer.followOn') : t('files.ui.explorer.followOff')}
            onClick={onToggleFollow}
          >
            {follow ? (
              <Link2 size={13} className="text-accent" />
            ) : (
              <Link2Off size={13} className="text-ink-3" />
            )}
          </button>
          <button
            className="btn-icon h-6 w-6"
            title={loading ? t('files.ui.refreshing') : t('files.ui.refreshDir')}
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={13} className={cn(loading && 'animate-spin')} />
          </button>
          <button
            className="btn-icon h-6 w-6"
            title={
              currentDir
                ? t('files.ui.explorer.uploadToTitle', { dir: currentDir })
                : t('files.ui.explorer.uploadPickTitle')
            }
            onClick={onUpload}
          >
            <Upload size={13} />
          </button>
          <button
            className="btn-icon h-6 w-6"
            title={
              currentDir
                ? t('files.ui.explorer.uploadFolderToTitle', { dir: currentDir })
                : t('files.ui.explorer.uploadFolderPickTitle')
            }
            onClick={onUploadFolder}
          >
            <FolderUp size={13} />
          </button>
          <button
            className="btn-icon h-6 w-6"
            title={
              currentDir ? t('files.ui.explorer.mkdirHereTitle') : t('files.ui.explorer.mkdirNeedDir')
            }
            disabled={!currentDir}
            onClick={onMkdir}
          >
            <Plus size={14} />
          </button>
        </>
      )}
    </div>
  )
}
