import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { remoteDirname } from '@/lib/utils'
import { invalidateDir } from '@/lib/dirCache'
import { useToastStore } from '../toastStore'
import { busyPathKey, fileTabKey } from './constants'
import type { SftpState } from './types'

const pendingEditorWrites = new Map<string, Promise<unknown>>()

/*
 * 远程编辑器：保存、冲突确认、脏状态与挂起打开请求。
 * 这里一律作用于「当前激活的编辑器」（editing 镜像），多标签管理在 editorSlice。
 */
export type SftpEditorSaveSlice = Pick<
  SftpState,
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
  setEditorDirty: (dirty) => {
    set((s) => {
      const key = s.activeEditorKey
      const editor = key ? s.editorsByKey[key] : undefined
      if (!key || !editor || editor.dirty === dirty) return s
      return { editorsByKey: { ...s.editorsByKey, [key]: { ...editor, dirty } } }
    })
  },

  noteEditorEdit: () => set((s) => ({ editorEditSeq: s.editorEditSeq + 1, editorConflict: null })),

  /*
   * 流结束可能发生在用户已切到别的标签之后，所以按 streamId 找文档，
   * 不能只看当前激活的那一个，否则后台标签会永远卡在 loading、无法保存。
   */
  finishEditorStream: (streamId) =>
    set((s) => {
      const key = Object.keys(s.editorsByKey).find((k) => s.editorsByKey[k].streamId === streamId)
      if (!key) return s
      const editor = s.editorsByKey[key]
      return {
        editorsByKey: { ...s.editorsByKey, [key]: { ...editor, loading: false, streamId: null } }
      }
    }),

  /*
   * 关闭确认条长在编辑器内部，requestCloseEditorTab 会先把标签切回前台再发请求，
   * 确认条不会显示在被隐藏的区域里。这里只保留旧名字做委托。
   */
  requestCloseEditor: () => get().requestCloseEditorTab(),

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
    const editorKey = fileTabKey(sessionId, editing.path)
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
      set((s) => {
        // 以 store 里的最新文档为底，不用开头抓的快照，否则会抹掉保存期间的 dirty 变化
        const latest = s.editorsByKey[editorKey]
        if (!latest || latest.rev !== editing.rev) return s
        const updated = { ...latest, size: savedStat.size, mtime: savedStat.mtime }
        return { editorsByKey: { ...s.editorsByKey, [editorKey]: updated } }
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
