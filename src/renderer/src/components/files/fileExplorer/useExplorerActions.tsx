import { Download, FileText, FolderPlus, FolderUp, Pencil, Terminal, Upload } from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import { busyPathKey, useSftpStore } from '@/stores/sftpStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { remoteDirname, remoteJoin } from '@/lib/utils'
import { isUnsafeForTerminal, shellQuote } from '@/lib/remotePath'
import { useI18n } from '@/i18n'
import type { MenuEntry } from '@/components/ui'
import { useUploadTarget, type UploadTargetDialogProps } from '../useUploadTarget'
import { targetDir } from './explorerHelpers'

export interface ExplorerActions {
  uploadDialogProps: UploadTargetDialogProps
  openUpload: () => Promise<void>
  openUploadFolder: (dir?: string) => Promise<void>
  mkdirAt: (parent: string, name: string) => Promise<void>
  mkdirDefault: () => void
  renameTo: (target: RemoteFile, name: string) => Promise<void>
  removeAt: (target: RemoteFile) => Promise<void>
  cdInTerminal: (dirPath: string) => Promise<void>
  menuItems: (target: RemoteFile | null) => MenuEntry[]
}

/**
 * 面板上的远端写操作与右键菜单：上传（先选目标目录，再选本地文件）、
 * 下载、新建、重命名、删除。执行链路都在 sftpStore / IPC，这里只做转发与行级锁。
 */
export function useExplorerActions({
  sessionId,
  currentDir,
  busySet,
  terminalReady,
  onMkdirDialog,
  onRenameDialog,
  onDelete
}: {
  sessionId: string | null
  currentDir: string
  busySet: Set<string>
  /** 当前会话是已连接的 SSH 会话：只有它背后才有一个能接 cd 的远端 shell */
  terminalReady: boolean
  onMkdirDialog: () => void
  onRenameDialog: () => void
  onDelete: (target: RemoteFile) => void
}): ExplorerActions {
  const { t } = useI18n()
  const bumpTree = useSftpStore((s) => s.bumpTree)
  const openEditor = useSftpStore((s) => s.openEditor)
  const openingEditor = useSftpStore((s) => s.openingEditor)
  const setPathBusy = useSftpStore((s) => s.setPathBusy)
  const downloadToStore = useSftpStore((s) => s.downloadTo)
  const downloadDefault = useSftpStore((s) => s.downloadToDefault)

  /* ---------- 上传：先选目标目录，再选本地文件 ---------- */
  /** 「确认目标目录 → 弹文件对话框」状态机，与文件树共用同一份实现 */
  const uploadTarget = useUploadTarget(sessionId, bumpTree)

  const openUpload = (): Promise<void> =>
    uploadTarget.request(
      currentDir,
      currentDir
        ? t('files.ui.explorer.currentBrowse', { dir: currentDir })
        : t('files.ui.explorer.noDirHint')
    )

  /**
   * 上传文件夹：同样先让用户确认**远端目标目录**（可以逐级进子目录），
   * 再弹系统的本地文件夹选择框。以前这里直接跳系统框，落点只能是当前目录，
   * 想传到别的（下级）目录根本没法表达。
   */
  const openUploadFolder = async (dir?: string): Promise<void> => {
    await uploadTarget.request(
      dir ?? currentDir,
      dir
        ? t('files.ui.explorer.targetFromSelection', { dir })
        : t('files.ui.explorer.pickFolderHint'),
      'folder'
    )
  }

  /* ---------- 右键菜单动作 ---------- */

  /** 上传到指定目录（右键「上传文件到此处」与空白处右键共用） */
  const openUploadTo = (dir: string): Promise<void> =>
    uploadTarget.request(dir, t('files.ui.explorer.targetFromSelection', { dir }))

  /** 下载：执行链路在 sftpStore.downloadTo / downloadToDefault，这里只做转发 */
  const downloadTo = (paths: string[], localDir?: string): Promise<unknown> =>
    downloadToStore(sessionId, paths, localDir)
  const downloadToDefault = (paths: string[]): Promise<unknown> =>
    downloadDefault(sessionId, paths)

  const mkdirAt = async (parent: string, name: string): Promise<void> => {
    if (!sessionId) return
    const done = await call(window.api.sftp.mkdir(sessionId, remoteJoin(parent, name)), {
      errorTitle: t('files.ui.err.mkdir')
    })
    if (done !== null) bumpTree()
  }

  /** 头部「+」：在当前目录直接建一个默认名的文件夹 */
  const mkdirDefault = (): void => {
    if (!currentDir) return
    void call(
      window.api.sftp.mkdir(sessionId!, remoteJoin(currentDir, t('files.ui.mkdirDefaultName'))),
      {
        silent: true
      }
    ).then(() => bumpTree())
  }

  const renameTo = async (target: RemoteFile, name: string): Promise<void> => {
    if (!sessionId) return
    if (busySet.has(busyPathKey(sessionId, target.path))) return
    setPathBusy(sessionId, target.path, true)
    try {
      const done = await call(
        window.api.sftp.rename(sessionId, target.path, remoteJoin(remoteDirname(target.path), name)),
        { errorTitle: t('files.ui.err.rename') }
      )
      if (done !== null) bumpTree()
    } finally {
      setPathBusy(sessionId, target.path, false)
    }
  }

  const removeAt = async (target: RemoteFile): Promise<void> => {
    if (!sessionId) return
    if (busySet.has(busyPathKey(sessionId, target.path))) return
    setPathBusy(sessionId, target.path, true)
    try {
      const ok = await call(window.api.sftp.remove(sessionId, target.path), {
        errorTitle: t('files.ui.err.delete')
      })
      if (ok !== null) {
        useToastStore.getState().push({
          kind: 'success',
          title: t('files.ui.toast.deletedItem', { name: target.name })
        })
        bumpTree()
      }
    } finally {
      setPathBusy(sessionId, target.path, false)
    }
  }

  /**
   * 终端进入此目录：把 cd 写进当前会话的 shell。
   * 单引号只能挡住 shell 元字符，挡不住控制字符 —— 它们会先被终端行规程 / readline
   * 吃掉（回车提前提交、^C 打断），恶意目录名可借此拼出任意命令，所以直接拒发。
   */
  const cdInTerminal = async (dirPath: string): Promise<void> => {
    if (!sessionId || !terminalReady) return
    if (isUnsafeForTerminal(dirPath)) {
      useToastStore.getState().push({
        kind: 'warning',
        title: t('files.ui.tree.cdBlocked'),
        detail: t('files.ui.tree.cdBlockedDetail')
      })
      return
    }
    await call(window.api.session.write(sessionId, `cd ${shellQuote(dirPath)}\r`), {
      errorTitle: t('files.ui.tree.cdFailed')
    })
  }

  /** 当前右键的目标集合：行 → 该行；空白处 → 当前目录 */
  const menuItems = (target: RemoteFile | null): MenuEntry[] => {
    /*
     * 文件行的目标目录是它自己所在的目录，不是 currentDir：
     * 树里能右键到展开深处的文件，用 currentDir 会把上传/新建落在外层目录。
     */
    const dir = targetDir(target, currentDir)
    // 正在删除/改名/改权限（或正在被打开）的行不允许再派发操作
    const locked = target
      ? busySet.has(busyPathKey(sessionId ?? '', target.path)) ||
        (openingEditor?.sessionId === sessionId && openingEditor?.path === target.path)
      : false
    return [
      /*
       * 指向目录的软链在列目录时已被解析成 type: 'directory'（isLink 仍为 true），
       * 这里统一按 directory 判定；'symlink' 是指向文件或已断开的链接，cd 进不去
       */
      ...(target && target.type === 'directory'
        ? [
            {
              label: t('files.ui.tree.cdHere'),
              icon: <Terminal size={12} />,
              disabled: !terminalReady || !sessionId,
              onClick: () => void cdInTerminal(target.path)
            }
          ]
        : []),
      ...(target && target.type !== 'directory'
        ? [
            {
              label: t('files.ui.edit'),
              icon: <Pencil size={12} />,
              disabled: locked,
              onClick: () => void openEditor(sessionId, target.path)
            },
            {
              label: t('files.ui.openWithLocal'),
              icon: <FileText size={12} />,
              disabled: locked || !sessionId,
              onClick: () => {
                if (!sessionId) return
                void call(window.api.sftp.openWithLocal(sessionId, target.path), {
                  errorTitle: t('files.ui.openWithLocal')
                })
              }
            }
          ]
        : []),
      {
        label: target
          ? target.type === 'directory'
            ? t('files.ui.explorer.downloadDir')
            : t('files.ui.explorer.download')
          : t('files.ui.explorer.downloadCurrent'),
        icon: <Download size={12} />,
        // 目录行顶上多了「终端进入此目录」，用分隔线把它和传输类动作隔开
        separatorBefore: target?.type === 'directory',
        disabled: !target && !currentDir,
        onClick: () => void downloadTo([target ? target.path : currentDir])
      },
      {
        label: t('files.ui.explorer.downloadDefault'),
        icon: <Download size={12} />,
        disabled: !target && !currentDir,
        onClick: () => void downloadToDefault([target ? target.path : currentDir])
      },
      {
        label:
          target?.type === 'directory'
            ? t('files.ui.explorer.uploadFileHere')
            : t('files.ui.explorer.uploadFileDir'),
        icon: <Upload size={12} />,
        separatorBefore: true,
        disabled: !dir,
        onClick: () => void openUploadTo(dir)
      },
      {
        label:
          target?.type === 'directory'
            ? t('files.ui.explorer.uploadFolderHere')
            : t('files.ui.explorer.uploadFolderDir'),
        icon: <FolderUp size={12} />,
        disabled: !dir,
        onClick: () => void openUploadFolder(dir)
      },
      {
        label: t('files.ui.newFolder'),
        icon: <FolderPlus size={12} />,
        disabled: !dir,
        onClick: onMkdirDialog
      },
      ...(target
        ? [
            {
              label: t('files.ui.rename'),
              separatorBefore: true,
              disabled: locked,
              onClick: onRenameDialog
            },
            {
              label:
                target.type === 'directory'
                  ? t('files.ui.explorer.deleteDir')
                  : t('files.ui.delete'),
              danger: true,
              disabled: locked,
              onClick: () => onDelete(target)
            }
          ]
        : [])
    ]
  }

  return {
    uploadDialogProps: uploadTarget.dialogProps,
    openUpload,
    openUploadFolder,
    mkdirAt,
    mkdirDefault,
    renameTo,
    removeAt,
    cdInTerminal,
    menuItems
  }
}
