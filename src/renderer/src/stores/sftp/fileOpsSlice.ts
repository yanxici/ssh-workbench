import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { localDirname, localJoin, remoteDirname, remoteJoin } from '@/lib/utils'
import { invalidateDir } from '@/lib/dirCache'
import { useToastStore } from '../toastStore'
import { busyPathKey } from './constants'
import type { SftpState } from './types'

/** 远程与本地文件操作：删除 / 新建目录 / 重命名 / 改权限 + 行级忙碌锁 */
export type SftpFileOpsSlice = Pick<
  SftpState,
  | 'setPathBusy'
  | 'removeRemote'
  | 'mkdirRemote'
  | 'renameRemote'
  | 'chmodRemote'
  | 'removeLocal'
  | 'mkdirLocal'
  | 'renameLocal'
>

export const createSftpFileOpsSlice: StateCreator<SftpState, [], [], SftpFileOpsSlice> = (
  set,
  get
) => ({
  /* ---------------- 远程操作 ---------------- */

  setPathBusy: (sessionId, path, busy) =>
    set((s) => {
      const key = busyPathKey(sessionId, path)
      const exists = s.busyPaths.includes(key)
      if (busy === exists) return s
      return {
        busyPaths: busy
          ? [...s.busyPaths, key]
          : s.busyPaths.filter((p) => p !== key)
      }
    }),

  removeRemote: async (path) => {
    const sessionId = get().sessionId
    if (!sessionId) return
    // 同一行已经在删：忽略重复请求，避免用户以为没点上又点一次
    if (get().busyPaths.includes(busyPathKey(sessionId, path))) return
    get().setPathBusy(sessionId, path, true)
    try {
      const done = await call(window.api.sftp.remove(sessionId, path), {
        errorTitle: tNow('files.ui.err.delete')
      })
      if (done !== null) {
        // 写操作后必须让缓存失效，否则再进这个目录看到的是删除前的旧列表
        invalidateDir(sessionId, remoteDirname(path))
        useToastStore.getState().push({ kind: 'success', title: tNow('files.ui.toast.deleted') })
        await get().refreshRemote()
      }
    } finally {
      get().setPathBusy(sessionId, path, false)
    }
  },

  mkdirRemote: async (name) => {
    const { sessionId, remoteDir } = get()
    if (!sessionId) return
    const done = await call(window.api.sftp.mkdir(sessionId, remoteJoin(remoteDir, name)), {
      errorTitle: tNow('files.ui.err.mkdir')
    })
    if (done !== null) {
      invalidateDir(sessionId, remoteDir)
      await get().refreshRemote()
    }
  },

  renameRemote: async (path, newName) => {
    const sessionId = get().sessionId
    if (!sessionId) return
    if (get().busyPaths.includes(busyPathKey(sessionId, path))) return
    get().setPathBusy(sessionId, path, true)
    try {
      const done = await call(
        window.api.sftp.rename(sessionId, path, remoteJoin(remoteDirname(path), newName)),
        { errorTitle: tNow('files.ui.err.rename') }
      )
      if (done !== null) {
        invalidateDir(sessionId, remoteDirname(path))
        await get().refreshRemote()
      }
    } finally {
      get().setPathBusy(sessionId, path, false)
    }
  },

  chmodRemote: async (path, mode) => {
    const sessionId = get().sessionId
    if (!sessionId) return
    if (get().busyPaths.includes(busyPathKey(sessionId, path))) return
    get().setPathBusy(sessionId, path, true)
    try {
      const done = await call(window.api.sftp.chmod(sessionId, path, mode), {
        errorTitle: tNow('files.ui.err.chmod')
      })
      if (done !== null) {
        invalidateDir(sessionId, remoteDirname(path))
        useToastStore
          .getState()
          .push({
            kind: 'success',
            title: tNow('files.ui.chmodUpdated', { mode: mode.toString(8) })
          })
        await get().refreshRemote()
      }
    } finally {
      get().setPathBusy(sessionId, path, false)
    }
  },

  /* ---------------- 本地操作 ---------------- */

  removeLocal: async (path) => {
    const done = await call(window.api.local.remove([path]), {
      errorTitle: tNow('files.ui.err.delete')
    })
    if (done !== null) {
      useToastStore.getState().push({ kind: 'success', title: tNow('files.ui.toast.deletedLocal') })
      await get().refreshLocal()
    }
  },

  mkdirLocal: async (name) => {
    const { localDir } = get()
    if (!localDir) return
    const done = await call(window.api.local.mkdir(localDir, name), {
      errorTitle: tNow('files.ui.err.mkdir')
    })
    if (done !== null) await get().refreshLocal()
  },

  renameLocal: async (path, newName) => {
    const done = await call(window.api.local.rename(path, localJoin(localDirname(path), newName)), {
      errorTitle: tNow('files.ui.err.rename')
    })
    if (done !== null) await get().refreshLocal()
  }
})
