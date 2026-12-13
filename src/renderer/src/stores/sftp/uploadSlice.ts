import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { normalizeRemoteDir, rememberUploadDir, resolveUploadDir } from '@/lib/uploadDir'
import { invalidateDir } from '@/lib/dirCache'
import { useToastStore } from '../toastStore'
import type { UploadResult } from './constants'
import type { SftpState } from './types'

/**
 * 上传执行链路的唯一实现：解析目标目录 → 记住 → 弹系统对话框 → 入队 → 失效缓存 → 提示。
 *
 * 抽出来之前，文件侧栏、会话文件树、双栏远程栏各自写了一遍（每份 19–26 行），
 * 改一处行为（比如目录解析兜底）就得同步改 4 个地方，漏一个就是「有的入口好使、有的不好使」。
 *
 * 用参数注入 get 而不是直接 useSftpStore.getState()：避免本模块在
 * 自身初始化期间引用自己的导出（circular），也让这个函数可以被单测直接驱动。
 */
async function pickAndUpload(
  get: () => { remoteDir: string },
  /**
   * 目标会话**必须由调用方传入**：这套执行链路同时服务双栏面板（会话挂在 store 上）
   * 和会话内文件树（每个会话树有自己的 sessionId）。以前这里读 get().sessionId，
   * 而 store.sessionId 只在 openFor 里赋值、全应用没有调用者 —— 于是文件树里的
   * 上传/下载全部静默 return null（点了没反应、也不报错）。
   */
  sessionId: string | null,
  remoteDir: string | undefined,
  kind: 'file' | 'folder',
  /**
   * 目录上传默认会跳过「大小与修改时间都一致」的文件（见 sftpManager.isUpToDate）。
   * 用户怀疑跳过判断出错时，用这个开关强制全量重传。
   */
  force = false
): Promise<UploadResult | null> {
  if (!sessionId) return null

  // 目标目录：显式指定 → 当前目录 → 上次用过 → 远端 home
  const target =
    normalizeRemoteDir(remoteDir ?? get().remoteDir) || (await resolveUploadDir(sessionId))
  if (!target) {
    useToastStore.getState().push({
      kind: 'warning',
      title: tNow('files.ui.toast.noTargetDir'),
      detail:
        kind === 'folder'
          ? tNow('files.ui.toast.enterDirUploadFolder')
          : tNow('files.ui.toast.enterDirUploadFile')
    })
    return null
  }
  rememberUploadDir(sessionId, target)

  const label =
    kind === 'folder'
      ? tNow('files.ui.toast.uploadKindFolder')
      : tNow('files.ui.toast.uploadKindFile')
  const res =
    kind === 'folder'
      ? await call(window.api.sftp.uploadFolderDialog(sessionId, target, true, force), {
          errorTitle: tNow('files.ui.toast.uploadFailedWithKind', { kind: label })
        })
      : await call(window.api.sftp.uploadDialog(sessionId, target, force), {
          errorTitle: tNow('files.ui.toast.uploadFailedWithKind', { kind: label })
        })
  if (!res || res.canceled) return null

  // 目标目录内容会变：先失效缓存，各面板按需重绘（它们自己决定刷新哪个树）
  invalidateDir(sessionId, target)
  useToastStore.getState().push({
    kind: 'info',
    title:
      kind === 'folder'
        ? tNow('files.ui.toast.queuedFolderUploads', { count: res.count })
        : tNow('files.ui.toast.queuedUploads', { count: res.count }),
    detail:
      kind === 'folder'
        ? tNow('files.ui.toast.targetFolderDetail', { target })
        : tNow('files.ui.toast.targetDetail', { target })
  })
  return { count: res.count, target }
}

/** 上传 / 下载入队（进度与任务控制见 progressSlice） */
export type SftpUploadSlice = Pick<
  SftpState,
  | 'uploadPaths'
  | 'uploadFileDialog'
  | 'uploadFolder'
  | 'requestUpload'
  | 'cancelUploadRequest'
  | 'downloadPaths'
  | 'downloadTo'
  | 'downloadToDefault'
>

export const createSftpUploadSlice: StateCreator<SftpState, [], [], SftpUploadSlice> = (
  set,
  get
) => ({
  uploadPaths: async (sessionId, localPaths, remoteDir, keepRoot) => {
    if (!sessionId || localPaths.length === 0) return

    // 目标目录按「显式指定 → 当前目录 → 上次目录 → 远端 home」解析；
    // 全都拿不到时不再静默 return（以前就是这样，用户点了没反应），
    // 而是弹出一个空白的目录选择框让用户自己填。
    const target = normalizeRemoteDir(remoteDir ?? get().remoteDir) || (await resolveUploadDir(sessionId))
    if (!target) {
      set({ uploadRequest: { localPaths, defaultDir: '' } })
      return
    }

    rememberUploadDir(sessionId, target)
    const ids = await call(
      window.api.sftp.upload(
        sessionId,
        localPaths,
        target,
        keepRoot !== undefined ? { keepRoot } : undefined
      ),
      { errorTitle: tNow('files.ui.err.upload') }
    )
    if (ids) {
      // 上传会改变目标目录内容：失效该目录并在完成后刷新，避免看到旧列表
      invalidateDir(sessionId, target)
      useToastStore.getState().push({
        kind: 'info',
        title: tNow('files.ui.toast.queuedUploads', { count: ids.length }),
        detail: tNow('files.ui.toast.targetDetail', { target })
      })
    }
  },

  uploadFileDialog: async (sessionId, remoteDir, force) =>
    pickAndUpload(get, sessionId, remoteDir, 'file', force),
  uploadFolder: async (sessionId, remoteDir, force) =>
    pickAndUpload(get, sessionId, remoteDir, 'folder', force),

  requestUpload: async (sessionId, localPaths, preferredDir) => {
    if (!sessionId || localPaths.length === 0) return
    const { remoteDir } = get()
    const defaultDir = await resolveUploadDir(sessionId, preferredDir ?? remoteDir)
    set({ uploadRequest: { localPaths, defaultDir } })
  },

  cancelUploadRequest: () => set({ uploadRequest: null }),

  downloadPaths: async (sessionId, remotePaths, localDir, options) => {
    const target = localDir ?? get().localDir
    if (!sessionId || remotePaths.length === 0 || !target) return null
    const ids = await call(window.api.sftp.download(sessionId, remotePaths, target, options), {
      errorTitle: tNow('files.ui.err.download')
    })
    if (!ids) return null
    useToastStore.getState().push({
      kind: 'info',
      title: tNow('files.ui.toast.queuedDownloads', { count: ids.length }),
      detail: tNow('files.ui.toast.targetDetail', { target })
    })
    return { count: ids.length, target }
  },

  downloadTo: async (sessionId, remotePaths, localDir) => {
    if (!sessionId || remotePaths.length === 0) return null
    // 给了目录就走上面那条（本地栏拖拽、右键「下载到左侧目录」）；
    // 没给就弹系统对话框，落点由用户临时决定
    if (localDir) return get().downloadPaths(sessionId, remotePaths, localDir)
    const res = await call(window.api.sftp.downloadDialog(sessionId, remotePaths), {
      errorTitle: tNow('files.ui.err.download')
    })
    if (!res || res.canceled) return null
    useToastStore.getState().push({
      kind: 'info',
      title: tNow('files.ui.toast.queuedDownloads', { count: res.count })
    })
    return { count: res.count, target: '' }
  },

  downloadToDefault: async (sessionId, remotePaths) => {
    if (!sessionId || remotePaths.length === 0) return null
    const dir = await call(window.api.sftp.downloadsDir(), { silent: true })
    return dir ? get().downloadPaths(sessionId, remotePaths, dir) : null
  }
})
