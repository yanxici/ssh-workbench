import type * as React from 'react'
import { useState } from 'react'
import {
  ChevronRight,
  Download,
  FileText,
  Folder,
  FolderPlus,
  FolderUp,
  Link2,
  Loader2,
  Pencil,
  ShieldCheck,
  Trash2,
  Upload
} from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import { busyPathKey, useSftpStore } from '@/stores/sftpStore'
import { call } from '@/lib/ipc'
import { cn, formatBytes } from '@/lib/utils'
import { useI18n } from '@/i18n'
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  useContextMenu,
  type MenuEntry
} from '@/components/ui'
import { useTreeRowActions } from './useTreeRowActions'

/* ------------------------------------------------------------------ *
 *  单行（含右键菜单与行内对话框）
 * ------------------------------------------------------------------ */

export function TreeRow({
  file,
  depth,
  index,
  expanded,
  selected,
  sessionId,
  onToggle,
  onSelect,
  onFocusRow,
  onNavigate,
  onOpenFile,
  onEnterDir,
  onRefresh,
  onUploadTo
}: {
  file: RemoteFile
  depth: number
  /** 在拍平行数组里的位置：键盘导航与移焦按它找行 */
  index: number
  expanded: boolean
  selected: boolean
  sessionId: string
  onToggle: (path: string) => void
  onSelect: (f: RemoteFile) => void
  onFocusRow: (f: RemoteFile) => void
  onNavigate: (index: number, key: string) => void
  onOpenFile: (f: RemoteFile) => void
  onEnterDir: (dir: string) => void
  onRefresh: () => void
  onUploadTo: (dir: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { menu, openMenu, closeMenu } = useContextMenu<string>()
  const openingEditor = useSftpStore((s) => s.openingEditor)
  const isBusy = useSftpStore((s) => s.busyPaths.includes(busyPathKey(sessionId, file.path)))
  const [dialog, setDialog] = useState<null | 'mkdir' | 'rename' | 'chmod'>(null)
  const [pendingDelete, setPendingDelete] = useState(false)
  const { mkdirAt, renameTo, chmodTo, removeThis, uploadHere, uploadFolderHere, downloadHere } =
    useTreeRowActions({ file, sessionId, isBusy, onRefresh, onUploadTo })

  const isDir = file.type === 'directory'
  const isOpening =
    openingEditor?.sessionId === sessionId && openingEditor?.path === file.path
  const rowLocked = isBusy || isOpening
  const toggle = (): void => onToggle(file.path)

  /**
   * 行级键盘：只处理落在行本身上的按键（e.target === currentTarget），
   * 行内按钮、冒泡上来的对话框输入框回车都不接；IME 组合态也放过。
   */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return
    switch (e.key) {
      case 'ArrowUp':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowRight':
        e.preventDefault()
        onNavigate(index, e.key)
        return
      case 'Enter':
        e.preventDefault()
        if (rowLocked) return
        onSelect(file)
        if (isDir) toggle()
        else onOpenFile(file)
        return
      case 'Delete':
        e.preventDefault()
        if (!rowLocked) setPendingDelete(true)
        return
    }
  }

  const menuItems = (): MenuEntry[] => [
    ...(isDir
      ? [
          { label: expanded ? t('files.ui.tree.collapse') : t('files.ui.tree.expand'), onClick: toggle },
          { label: t('files.ui.tree.cdHere'), onClick: () => onEnterDir(file.path) },
          {
            label: t('files.ui.explorer.uploadFileHere'),
            icon: <Upload size={12} />,
            onClick: () => uploadHere()
          },
          {
            label: t('files.ui.explorer.uploadFolderHere'),
            icon: <FolderUp size={12} />,
            onClick: () => void uploadFolderHere()
          },
          {
            label: t('files.ui.newFolder'),
            icon: <FolderPlus size={12} />,
            onClick: () => setDialog('mkdir')
          }
        ]
      : [
          {
            label: t('files.ui.edit'),
            icon: <Pencil size={12} />,
            disabled: rowLocked,
            onClick: () => onOpenFile(file)
          },
          {
            label: t('files.ui.openWithLocal'),
            icon: <FileText size={12} />,
            disabled: rowLocked,
            onClick: () => {
              void call(window.api.sftp.openWithLocal(sessionId, file.path), {
                errorTitle: t('files.ui.openWithLocal')
              })
            }
          }
        ]),
    {
      label: isDir ? t('files.ui.explorer.downloadDir') : t('files.ui.explorer.download'),
      icon: <Download size={12} />,
      onClick: () => void downloadHere()
    },
    { label: t('files.ui.rename'), disabled: rowLocked, onClick: () => setDialog('rename') },
    {
      label: t('files.ui.chmod'),
      icon: <ShieldCheck size={12} />,
      disabled: rowLocked,
      onClick: () => setDialog('chmod')
    },
    {
      label: t('files.ui.delete'),
      icon: <Trash2 size={12} />,
      danger: true,
      separatorBefore: true,
      disabled: rowLocked,
      onClick: () => setPendingDelete(true)
    }
  ]

  return (
    <>
      <div
        tabIndex={0}
        data-row-index={index}
        data-path={file.path}
        className={cn(
          'density-file-row flex cursor-default items-center gap-1.5 rounded-sm py-[2px] pr-1.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-accent/50',
          selected ? 'bg-accent/15 text-ink' : 'text-ink-2 hover:bg-hover/60',
          rowLocked && 'opacity-60'
        )}
        style={{ paddingLeft: 6 + depth * 12 }}
        onFocus={(e) => {
          if (e.target === e.currentTarget) onFocusRow(file)
        }}
        onKeyDown={onKeyDown}
        onClick={(e) => {
          e.stopPropagation()
          onSelect(file)
        }}
        onDoubleClick={() => {
          if (rowLocked) return
          if (isDir) {
            toggle()
            onEnterDir(file.path)
          } else onOpenFile(file)
        }}
        onContextMenu={(e) => {
          if (rowLocked) {
            e.preventDefault()
            return
          }
          // 右键也记为焦点行：菜单/对话框挂在本行里，滚出视口时不能被虚拟器卸载
          onFocusRow(file)
          openMenu(e, file.path)
        }}
        title={file.path}
      >
        {isDir ? (
          <button
            tabIndex={-1}
            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-ink-3"
            disabled={rowLocked}
            onClick={(e) => {
              e.stopPropagation()
              toggle()
            }}
          >
            <ChevronRight size={11} className={cn('chev-rot shrink-0', expanded && 'rotate-90')} />
          </button>
        ) : (
          <span className="w-3.5 shrink-0" />
        )}

        {rowLocked ? (
          <Loader2 size={12} className="shrink-0 animate-spin text-ink-3" />
        ) : isDir ? (
          <Folder size={12} className="shrink-0 text-accent/80" />
        ) : file.isLink ? (
          <Link2 size={12} className="shrink-0 text-warning/80" />
        ) : (
          <FileText size={12} className="shrink-0 text-ink-3" />
        )}

        <span className="min-w-0 flex-1 truncate">{file.name}</span>

        {!isDir && (
          <span className="shrink-0 font-mono text-3xs text-ink-3/70">
            {formatBytes(file.size)}
          </span>
        )}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={closeMenu} />}

      <PromptDialog
        open={dialog !== null}
        title={
          dialog === 'rename'
            ? t('files.ui.rename')
            : dialog === 'chmod'
              ? t('files.ui.chmod')
              : t('files.ui.newFolder')
        }
        label={
          dialog === 'chmod'
            ? t('files.ui.chmodPrompt')
            : dialog === 'rename'
              ? t('files.ui.newName')
              : t('files.ui.folderName')
        }
        defaultValue={
          dialog === 'rename'
            ? file.name
            : dialog === 'chmod'
              ? (file.mode & 0o777).toString(8).padStart(3, '0')
              : ''
        }
        onCancel={() => setDialog(null)}
        onConfirm={(value) => {
          const kind = dialog
          setDialog(null)
          if (kind === 'mkdir') void mkdirAt(value)
          else if (kind === 'rename') void renameTo(value)
          else if (kind === 'chmod') void chmodTo(value)
        }}
      />

      <ConfirmDialog
        open={pendingDelete}
        title={t('files.ui.deleteRemote.title')}
        danger
        confirmText={t('files.ui.delete')}
        message={
          <>
            {t('files.ui.deleteRemote.prefix')}
            {isDir ? t('files.ui.deleteRemote.kindDir') : t('files.ui.deleteRemote.kindFile')}
            <span className="font-medium text-ink">「{file.name}」</span>
            {t('files.ui.deleteRemote.suffix')}
            <div className="mt-2 selectable break-all font-mono text-2xs text-ink-3">{file.path}</div>
            {isDir && <div className="mt-1 text-2xs text-danger">{t('files.ui.deleteRemote.dirWarn')}</div>}
          </>
        }
        onCancel={() => setPendingDelete(false)}
        onConfirm={() => {
          setPendingDelete(false)
          void removeThis()
        }}
      />
    </>
  )
}
