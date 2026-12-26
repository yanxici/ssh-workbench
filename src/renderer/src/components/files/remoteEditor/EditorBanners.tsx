import type * as React from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import type { RemoteTextReadMode } from '@shared/types'
import type { EditorConflict, EditorTabMeta } from '@/stores/sftpStore'
import { useI18n } from '@/i18n'
import { formatBytes } from '@/lib/utils'
import { percentOf } from '@/lib/progress'
import { ProgressBar } from '@/components/ui'

/** 保存前远端已变更或含解码乱码：覆盖 / 重新加载 / 取消 三态确认条 */
export function EditorConflictBar({
  path,
  conflict,
  onOverwrite,
  onResolveConflict
}: {
  path: string
  conflict: EditorConflict
  onOverwrite: (conflict: EditorConflict) => void
  onResolveConflict: (mode: 'reload' | 'cancel', expected: EditorConflict) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const isDecodeError = conflict.reason === 'decode-errors'
  return (
    <div
      data-editor-conflict-bar=""
      data-editor-conflict-reason={conflict.reason ?? 'remote-changed'}
      className={
        isDecodeError
          ? 'flex h-8 shrink-0 items-center gap-2 border-b border-danger/60 bg-danger/10 px-3 text-2xs text-danger'
          : 'flex h-8 shrink-0 items-center gap-2 border-b border-warning/50 bg-warning/10 px-3 text-2xs text-warning'
      }
    >
      <AlertTriangle size={12} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        {isDecodeError
          ? t('editor.decodeSaveConfirm', { path })
          : t('files.ui.editor.conflictConfirm', { path })}
      </span>
      <button
        className={isDecodeError ? 'btn btn-danger h-6 px-2 text-2xs' : 'btn h-6 px-2 text-2xs'}
        onClick={() => onOverwrite(conflict)}
      >
        {isDecodeError
          ? t('editor.decodeOverwriteWithBackup')
          : t('files.ui.editor.conflictOverwrite')}
      </button>
      <button className="btn h-6 px-2 text-2xs" onClick={() => onResolveConflict('reload', conflict)}>
        {t('files.ui.editor.conflictReload')}
      </button>
      <button className="btn h-6 px-2 text-2xs" onClick={() => onResolveConflict('cancel', conflict)}>
        {t('files.ui.editor.conflictCancel')}
      </button>
    </div>
  )
}

/** 流式载入进度 / 载入失败横幅 */
export function EditorLoadBanner({
  loading,
  received,
  initialBytes,
  readMode
}: {
  loading: boolean
  received: number
  initialBytes: number
  readMode?: RemoteTextReadMode
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      data-editor-load-banner=""
      className="flex h-7 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3 text-2xs text-ink-3"
    >
      {loading ? (
        <Loader2 size={12} className="shrink-0 animate-spin text-accent" />
      ) : (
        <AlertTriangle size={12} className="shrink-0 text-warning" />
      )}
      <span className="min-w-0 flex-1 truncate">
        {loading
          ? t('editor.loadingProgress', {
              loaded: formatBytes(received),
              total: formatBytes(initialBytes)
            })
          : t('editor.loadError')}
      </span>
      {/*
        * 无压缩直读兼容通道的轻提示：只在 sftp 模式出现，
        * 一行 h-7 内不改变工具栏高度，也不抢进度文字的主位。
        */}
      {loading && readMode === 'sftp' && (
        <span
          className="shrink-0 text-3xs text-ink-3/70"
          title={t('editor.sftpChannelTitle')}
        >
          {t('editor.sftpChannel')}
        </span>
      )}
      {loading && <ProgressBar className="w-28 shrink-0" value={percentOf(received, initialBytes)} />}
    </div>
  )
}

/** 有未保存改动时要打开另一个文件：继续编辑 / 丢弃并打开 / 保存并打开 */
export function EditorPendingOpenBar({
  pendingOpen,
  saving,
  onCancelPendingOpen,
  onConfirmPendingOpen,
  onSaveAndOpen
}: {
  pendingOpen: EditorTabMeta
  saving: boolean
  onCancelPendingOpen: () => void
  onConfirmPendingOpen: (expected: EditorTabMeta) => void
  onSaveAndOpen: (open: EditorTabMeta) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      data-editor-pending-bar=""
      className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-warning/10 px-3 py-2 text-xs"
    >
      <span className="flex min-w-0 items-center gap-1.5 text-ink">
        <AlertTriangle size={13} className="shrink-0 text-warning" />
        <span className="min-w-0 truncate" title={pendingOpen.path}>
          {t('editor.pendingOpen', { path: pendingOpen.path })}
        </span>
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          onClick={onCancelPendingOpen}
        >
          {t('editor.keepEditing')}
        </button>
        <button
          type="button"
          className="btn h-6 px-2 text-2xs text-danger"
          onClick={() => onConfirmPendingOpen(pendingOpen)}
        >
          {t('editor.discardOpen')}
        </button>
        <button
          type="button"
          className="btn btn-primary h-6 px-2 text-2xs"
          disabled={saving}
          onClick={() => onSaveAndOpen(pendingOpen)}
        >
          {t('editor.saveAndOpen')}
        </button>
      </div>
    </div>
  )
}

/** 关闭脏文档的确认条：继续编辑 / 丢弃并关闭 / 保存并关闭 */
export function EditorCloseConfirmBar({
  saving,
  onKeepEditing,
  onDiscardClose,
  onSaveAndClose
}: {
  saving: boolean
  onKeepEditing: () => void
  onDiscardClose: () => void
  onSaveAndClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      data-editor-close-confirm=""
      className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-warning/10 px-3 py-2 text-xs"
    >
      <span className="flex items-center gap-1.5 text-ink">
        <AlertTriangle size={13} className="shrink-0 text-warning" />
        {t('editor.dirtyPrompt')}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          onClick={onKeepEditing}
        >
          {t('editor.keepEditing')}
        </button>
        <button
          type="button"
          data-editor-discard-close=""
          className="btn h-6 px-2 text-2xs text-danger"
          onClick={onDiscardClose}
        >
          {t('editor.discardClose')}
        </button>
        <button
          type="button"
          className="btn btn-primary h-6 px-2 text-2xs"
          disabled={saving}
          onClick={onSaveAndClose}
        >
          {t('editor.saveAndClose')}
        </button>
      </div>
    </div>
  )
}

/** 编辑器标签达到上限且全脏时的确认条：取消 / 放弃最旧草稿并打开 */
export function EditorTabsLimitBar({
  pending,
  count,
  onConfirm,
  onCancel
}: {
  pending: EditorTabMeta
  count: number
  onConfirm: () => void
  onCancel: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      data-editor-tabs-limit-bar=""
      className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-warning/10 px-3 py-2 text-xs"
    >
      <span className="flex min-w-0 items-center gap-1.5 text-ink">
        <AlertTriangle size={13} className="shrink-0 text-warning" />
        <span className="min-w-0 truncate">
          {t('editor.tabsLimitAllDirty', { count, path: pending.path })}
        </span>
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          onClick={onCancel}
        >
          {t('editor.tabsLimitCancel')}
        </button>
        <button
          type="button"
          className="btn btn-danger h-6 px-2 text-2xs"
          onClick={onConfirm}
        >
          {t('editor.tabsLimitConfirm')}
        </button>
      </div>
    </div>
  )
}
