import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { remoteDirname } from '@/lib/utils'
import { invalidateDir } from '@/lib/dirCache'
import { useToastStore } from '../toastStore'
import { busyPathKey, fileTabKey } from './constants'
import type { SftpState } from './types'

const pendingEditorWrites = new Map<string, Promise<unknown>>()

/** 远程编辑器：保存、冲突确认、脏状态与挂起打开请求 */
export type SftpEditorSaveSlice = Pick<
  SftpState,
  | 'setEditorTabActive'
  | 'setEditorDirty'
  | 'noteEditorEdit'
  | 'finishEditorStream'
  | 'requestCloseEditor'
  | 'confirmPendingEditorOpen'
  | 'cancelPendingEditorOpen'
  | 'saveEditor'
  | 'resolveEditorConflict'
>

export const createSftpEditorSaveSlice: StateCreator<SftpState, [], [], SftpEditorSaveSlice> = (
  set,
  get
) => ({
  setEditorTabActive: (active) => {
    if (active && get().activeEditorKey) {
      set({ editorTabActive: active, activeLogKey: null })
    } else {
      set({ editorTabActive: active })
    }
  },

  setEditorDirty: (dirty) => {
    set((s) => {
      const key = s.activeEditorKey
      if (!key || !s.editorsByKey[key]) return { editorDirty: dirty }
      const editor = s.editorsByKey[key]
      const updated = { ...editor, dirty }
      return {
        editorDirty: dirty,
        editorsByKey: { ...s.editorsByKey, [key]: updated },
        editing: s.editing?.path === editor.path && s.editing.sessionId === editor.sessionId
          ? updated
          : s.editing
      }
    })
  },

  noteEditorEdit: () => set((s) => ({ editorEditSeq: s.editorEditSeq + 1, editorConflict: null })),

  finishEditorStream: (streamId) =>
    set((s) =>
      s.editing && s.editing.streamId === streamId
        ? { editing: { ...s.editing, loading: false, streamId: null } }
        : s
    ),

  /*
   * 关闭确认条长在编辑器内部。编辑器不在前台时（用户从文件标签的 × 关闭），
   * 只递增计数会让确认条显示在一块被隐藏的区域里，看起来「点了没反应」。
   * 先把标签切回前台，再发关闭请求。
   */
  requestCloseEditor: () =>
    set((s) => ({
      editorTabActive: true,
      editorCloseRequest: s.editorCloseRequest + 1
    })),

  confirmPendingEditorOpen: async (expected) => {
    const pending = get().pendingEditorOpen
    if (!pending || pending !== expected) return
    /*
     * 只清挂起请求，不预清 editorDirty：新文件读失败时旧文档还留在编辑器里，
     * 提前清掉会让用户以为修改已经没了。force=true 会绕过脏检查，读成功后
     * openEditor 自己会把脏标记归零。
     */
    set({ pendingEditorOpen: null })
    await get().openEditor(pending.sessionId, pending.path, true)
  },

  cancelPendingEditorOpen: () => set({ pendingEditorOpen: null }),

  saveEditor: async (content, opts) => {
    const { editing, editorEditSeq: editSeq, editorConflict } = get()
    const sessionId = editing?.sessionId
    if (!sessionId || !editing) return false
    if (editing.loading) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('editor.waitLoad')
      })
      return false
    }
    const ownsDocument = (): boolean => get().editing?.rev === editing.rev
    const key = busyPathKey(sessionId, editing.path)
    const previousWrite = pendingEditorWrites.get(key)
    if (previousWrite) {
      await previousWrite
      if (!ownsDocument() || get().editorEditSeq !== editSeq) return false
    }
    if (opts?.overwrite) {
      if (
        opts.overwrite !== editorConflict ||
        editorConflict.rev !== editing.rev ||
        editorConflict.editSeq !== editSeq
      ) return false
      set({ editorConflict: null })
    } else if (editing.mtime !== undefined) {
      const remoteStat = await call(window.api.sftp.stat(sessionId, editing.path), {
        errorTitle: tNow('files.ui.err.save')
      })
      if (!remoteStat || !ownsDocument()) return false
      if (get().editorEditSeq !== editSeq) {
        useToastStore.getState().push({ kind: 'warning', title: tNow('editor.changedWhileSaving') })
        return false
      }
      if (remoteStat.mtime !== editing.mtime || remoteStat.size !== editing.size) {
        set({
          editorConflict: {
            sessionId,
            path: editing.path,
            rev: editing.rev,
            editSeq,
            open: opts?.open,
            close: opts?.close === true
          }
        })
        return false
      }
    }
    const writing = call(
      window.api.sftp.writeText(sessionId, editing.path, content, editing.encoding),
      { errorTitle: tNow('files.ui.err.save') }
    )
    pendingEditorWrites.set(key, writing)
    try {
      if ((await writing) === null) return false
    } finally {
      pendingEditorWrites.delete(key)
    }
    const savedStat = await call(window.api.sftp.stat(sessionId, editing.path), {
      silent: true
    })
    useToastStore.getState().push({
      kind: 'success',
      title: tNow('files.ui.toast.savedRemote'),
      detail: tNow('files.ui.toast.savedBackup', { path: editing.path })
    })
    if (savedStat && ownsDocument()) {
      const editorKey = fileTabKey(sessionId, editing.path)
      set((s) => {
        const updated = { ...editing, size: savedStat.size, mtime: savedStat.mtime }
        return {
          editing: updated,
          editorsByKey: { ...s.editorsByKey, [editorKey]: updated }
        }
      })
    }
    /*
     * 作废的是**父目录**的缓存，不是文件本身。
     * dirCache 按目录索引（key 是目录路径），传文件路径进去等于什么都没删：
     * 保存完切回来，侧栏还显示旧的大小和修改时间。
     */
    invalidateDir(sessionId, remoteDirname(editing.path))
    get().bumpTree()
    void get().refreshRemote()
    return ownsDocument()
  },

  resolveEditorConflict: async (mode, expected) => {
    const conflict = get().editorConflict
    if (!conflict || conflict !== expected || get().editing?.rev !== conflict.rev) return
    set({ editorConflict: null })
    if (mode === 'reload') {
      await get().openEditor(conflict.sessionId, conflict.path, true)
    }
  }
})
