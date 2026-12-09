import type { RemoteFile } from '@shared/types'
import { useSftpStore } from '@/stores/sftpStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { parseOctalMode, remoteDirname, remoteJoin } from '@/lib/utils'
import { useI18n } from '@/i18n'

export interface TreeRowActions {
  mkdirAt: (value: string) => Promise<void>
  renameTo: (value: string) => Promise<void>
  chmodTo: (value: string) => Promise<void>
  removeThis: () => Promise<void>
  uploadHere: () => void
  uploadFolderHere: () => Promise<void>
  downloadHere: () => Promise<void>
}

/**
 * 单行的远端写操作：新建 / 重命名 / 权限 / 删除 / 上传 / 下载。
 * 上传执行链路统一在 store 里，这一层只负责「点了 → 刷新这级目录」。
 */
export function useTreeRowActions({
  file,
  sessionId,
  isBusy,
  onRefresh,
  onUploadTo
}: {
  file: RemoteFile
  sessionId: string
  isBusy: boolean
  onRefresh: () => void
  onUploadTo: (dir: string) => void
}): TreeRowActions {
  const { t } = useI18n()
  const downloadTo = useSftpStore((s) => s.downloadTo)
  const uploadFolder = useSftpStore((s) => s.uploadFolder)
  const setPathBusy = useSftpStore((s) => s.setPathBusy)
  const isDir = file.type === 'directory'

  const mkdirAt = async (value: string): Promise<void> => {
    const done = await call(window.api.sftp.mkdir(sessionId, remoteJoin(file.path, value)), {
      errorTitle: t('files.ui.err.mkdir')
    })
    if (done !== null) onRefresh()
  }

  const renameTo = async (value: string): Promise<void> => {
    if (isBusy) return
    setPathBusy(sessionId, file.path, true)
    try {
      const done = await call(
        window.api.sftp.rename(sessionId, file.path, remoteJoin(remoteDirname(file.path), value)),
        { errorTitle: t('files.ui.err.rename') }
      )
      if (done !== null) onRefresh()
    } finally {
      setPathBusy(sessionId, file.path, false)
    }
  }

  const chmodTo = async (value: string): Promise<void> => {
    if (isBusy) return
    const mode = parseOctalMode(value)
    // 解析失败要出声：静默 return 会让人以为权限已经改了
    if (mode === null) {
      useToastStore.getState().push({ kind: 'warning', title: t('files.ui.chmodInvalid') })
      return
    }
    setPathBusy(sessionId, file.path, true)
    try {
      const done = await call(window.api.sftp.chmod(sessionId, file.path, mode), {
        errorTitle: t('files.ui.err.chmod')
      })
      if (done !== null) {
        useToastStore
          .getState()
          .push({ kind: 'success', title: t('files.ui.chmodUpdated', { mode: value }) })
        onRefresh()
      }
    } finally {
      setPathBusy(sessionId, file.path, false)
    }
  }

  const removeThis = async (): Promise<void> => {
    if (isBusy) return
    setPathBusy(sessionId, file.path, true)
    try {
      const done = await call(window.api.sftp.remove(sessionId, file.path), {
        errorTitle: t('files.ui.err.delete')
      })
      if (done !== null) {
        useToastStore
          .getState()
          .push({ kind: 'success', title: t('files.ui.toast.deletedItem', { name: file.name }) })
        onRefresh()
      }
    } finally {
      setPathBusy(sessionId, file.path, false)
    }
  }

  const uploadHere = (): void => {
    onUploadTo(isDir ? file.path : remoteDirname(file.path))
  }

  /** 上传文件夹到本行的落点（目录本身 / 文件所在目录） */
  const uploadFolderHere = async (): Promise<void> => {
    const res = await uploadFolder(sessionId, isDir ? file.path : remoteDirname(file.path))
    if (res) onRefresh()
  }

  const downloadHere = async (): Promise<void> => {
    await downloadTo(sessionId, [file.path])
  }

  return { mkdirAt, renameTo, chmodTo, removeThis, uploadHere, uploadFolderHere, downloadHere }
}
