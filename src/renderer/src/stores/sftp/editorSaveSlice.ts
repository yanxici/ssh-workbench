import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { remoteDirname } from '@/lib/utils'
import { invalidateDir } from '@/lib/dirCache'
import { useToastStore } from '../toastStore'
import { readEditorDraft, markEditorDraftSaved } from './draftRegistry'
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
  | 'markEditorDecodeErrors'
  | 'requestCloseEditor'
  | 'confirmPendingEditorOpen'
  | 'cancelPendingEditorOpen'
  | 'saveEditor'
  | 'saveAllEditors'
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
  finishEditorStream: (streamId, failed = false) =>
    set((s) => {
      const key = Object.keys(s.editorsByKey).find((k) => s.editorsByKey[k].streamId === streamId)
      if (!key) return s
      const editor = s.editorsByKey[key]
      return {
        editorsByKey: {
          ...s.editorsByKey,
          [key]: { ...editor, loading: false, streamId: null, loadError: failed }
        }
      }
    }),

  markEditorDecodeErrors: (streamId) =>
    set((s) => {
      const key = Object.keys(s.editorsByKey).find((k) => s.editorsByKey[k].streamId === streamId)
      if (!key) return s
      const editor = s.editorsByKey[key]
      if (editor.decodeErrors) return s
      return {
        editorsByKey: { ...s.editorsByKey, [key]: { ...editor, decodeErrors: true } }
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
    const prev = get().editing
    /*
     * 只清挂起请求，不预清 editorDirty：新文件读失败时旧文档还留在编辑器里，
     * 提前清掉会让用户以为修改已经没了。force=true 会绕过脏检查；
     * 新文件确实切成功后，再把用户明确要求放弃的旧脏文档从标签中移除。
     */
    set({ pendingEditorOpen: null })
    await get().openEditor(pending.sessionId, pending.path, true)
    const targetKey = fileTabKey(pending.sessionId, pending.path)
    if (
      prev &&
      (prev.sessionId !== pending.sessionId || prev.path !== pending.path) &&
      get().activeEditorKey === targetKey
    ) {
      const prevKey = fileTabKey(prev.sessionId, prev.path)
      const latestPrev = get().editorsByKey[prevKey]
      if (latestPrev && latestPrev.rev === prev.rev) {
        if (latestPrev.streamId) {
          void call(window.api.sftp.cancelReadText(latestPrev.streamId), { silent: true })
        }
        if (typeof window !== 'undefined' && typeof window.api?.editor?.evict === 'function') {
          void call(window.api.editor.evict(prevKey), { silent: true })
        }
        set((s) => {
          const cur = s.editorsByKey[prevKey]
          if (!cur || cur.rev !== prev.rev) return s
          const nextByKey = { ...s.editorsByKey }
          delete nextByKey[prevKey]
          const nextTabs = s.editorTabs.filter(
            (t) => !(t.sessionId === prev.sessionId && t.path === prev.path)
          )
          return { editorsByKey: nextByKey, editorTabs: nextTabs }
        })
      }
    }
  },

  cancelPendingEditorOpen: () => set({ pendingEditorOpen: null }),

  saveEditor: async (content, opts) => {
    const { editing, editorEditSeq: editSeq } = get()
    const sessionId = editing?.sessionId
    if (!sessionId || !editing) return false
    if (editing.loading || editing.loadError) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow(editing.loadError ? 'editor.partialReadonly' : 'editor.waitLoad')
      })
      return false
    }
    const editorKey = fileTabKey(sessionId, editing.path)
    const ownsDocument = (): boolean => get().editing?.rev === editing.rev
    const key = busyPathKey(sessionId, editing.path)
    const previousWrite = pendingEditorWrites.get(key)
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    const chained = previousWrite ? previousWrite.then(() => gate, () => gate) : gate
    pendingEditorWrites.set(key, chained)
    let confirmedDecodeOverwrite = false
    try {
      if (previousWrite) {
        await previousWrite.catch(() => undefined)
        if (!ownsDocument() || get().editorEditSeq !== editSeq) return false
      }
      const curEditing = get().editing
      const editorConflict = get().editorConflict
      if (!curEditing || curEditing.rev !== editing.rev) return false
      confirmedDecodeOverwrite = Boolean(
        opts?.overwrite &&
          opts.overwrite === editorConflict &&
          editorConflict.reason === 'decode-errors' &&
          editorConflict.rev === curEditing.rev &&
          editorConflict.editSeq === editSeq
      )
      if (opts?.overwrite) {
        if (
          opts.overwrite !== editorConflict ||
          editorConflict.rev !== curEditing.rev ||
          editorConflict.editSeq !== editSeq
        ) return false
        set({ editorConflict: null })
      } else if (curEditing.decodeErrors) {
        // 文件存在无法解码的乱码字节：常规保存必须先经高风险覆盖确认，绝不静默覆盖原始字节
        set({
          editorConflict: {
            sessionId,
            path: curEditing.path,
            rev: curEditing.rev,
            editSeq,
            open: opts?.open,
            close: opts?.close === true,
            reason: 'decode-errors'
          }
        })
        return false
      } else if (curEditing.mtime !== undefined) {
        const remoteStat = await call(window.api.sftp.stat(sessionId, curEditing.path), {
          errorTitle: tNow('files.ui.err.save')
        })
        if (!remoteStat || !ownsDocument()) return false
        if (get().editorEditSeq !== editSeq) {
          useToastStore.getState().push({ kind: 'warning', title: tNow('editor.changedWhileSaving') })
          return false
        }
        if (remoteStat.mtime !== curEditing.mtime || remoteStat.size !== curEditing.size) {
          set({
            editorConflict: {
              sessionId,
              path: curEditing.path,
              rev: curEditing.rev,
              editSeq,
              open: opts?.open,
              close: opts?.close === true,
              reason: 'remote-changed'
            }
          })
          return false
        }
      }
      if (curEditing.decodeErrors && !confirmedDecodeOverwrite) {
        // 刚确认完远端变更冲突，但文件仍含乱码字节：再过一次乱码高风险确认，确保保留备份
        set({
          editorConflict: {
            sessionId,
            path: curEditing.path,
            rev: curEditing.rev,
            editSeq,
            open: opts?.open,
            close: opts?.close === true,
            reason: 'decode-errors'
          }
        })
        return false
      }
      const written = await call(
        window.api.sftp.writeText(
          sessionId,
          curEditing.path,
          content,
          curEditing.encoding,
          confirmedDecodeOverwrite ? { preserveBackup: true } : undefined
        ),
        { errorTitle: tNow('files.ui.err.save') }
      )
      if (written === null) return false
    } finally {
      releaseGate()
      if (pendingEditorWrites.get(key) === chained) {
        pendingEditorWrites.delete(key)
      }
    }
    const savedStat = await call(window.api.sftp.stat(sessionId, editing.path), {
      silent: true
    })
    useToastStore.getState().push({
      kind: 'success',
      title: tNow(
        confirmedDecodeOverwrite ? 'editor.savedRemoteWithBackup' : 'files.ui.toast.savedRemote'
      ),
      detail: editing.path
    })
    if (ownsDocument()) {
      set((s) => {
        // 以 store 里的最新文档为底，不用开头抓的快照，否则会抹掉保存期间的 dirty 变化
        const latest = s.editorsByKey[editorKey]
        if (!latest || latest.rev !== editing.rev) return s
        const nextDecodeErrors = confirmedDecodeOverwrite ? false : latest.decodeErrors
        // 保存成功后即使 stat 失败也要同步更新基线内容，防止切换重开时回显旧内容
        const updated = savedStat
          ? {
              ...latest,
              content,
              size: savedStat.size,
              mtime: savedStat.mtime,
              decodeErrors: nextDecodeErrors
            }
          : { ...latest, content, decodeErrors: nextDecodeErrors }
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
    // 「保存并关闭」期间若有新编辑，返回 false 阻止旧回包关闭文档或清掉新草稿的脏标记
    if (opts?.close && get().editorEditSeq !== editSeq) return false
    return ownsDocument()
  },

  saveAllEditors: async () => {
    const state = get()
    const seen = new Set<string>()
    const keys: string[] = []
    for (const tab of state.editorTabs) {
      const k = fileTabKey(tab.sessionId, tab.path)
      if (!seen.has(k)) {
        seen.add(k)
        keys.push(k)
      }
    }
    for (const k of Object.keys(state.editorsByKey)) {
      if (!seen.has(k)) {
        seen.add(k)
        keys.push(k)
      }
    }

    let allSaved = true
    let savedAny = false
    for (const key of keys) {
      const doc = get().editorsByKey[key]
      if (!doc || !doc.dirty) continue
      if (doc.loading || doc.loadError || doc.decodeErrors) {
        allSaved = false
        continue
      }
      // 优先从实时读取表拿后台标签的最新文本，读不到就回退 store 里的 content
      const content = readEditorDraft(key, doc.rev) ?? doc.content
      const prevWrite = pendingEditorWrites.get(busyPathKey(doc.sessionId, doc.path))
      if (prevWrite) await prevWrite
      // 冲突检查：只有文件首次读时带 mtime 的才需要比对
      if (doc.mtime !== undefined) {
        const remoteStat = await call(window.api.sftp.stat(doc.sessionId, doc.path), {
          silent: true
        })
        if (!remoteStat) {
          allSaved = false
          continue
        }
        if (remoteStat.mtime !== doc.mtime || remoteStat.size !== doc.size) {
          allSaved = false
          continue
        }
      }
      const writing = call(
        window.api.sftp.writeText(doc.sessionId, doc.path, content, doc.encoding),
        { silent: true }
      )
      pendingEditorWrites.set(busyPathKey(doc.sessionId, doc.path), writing)
      try {
        const written = await writing
        if (written === null) {
          allSaved = false
          continue
        }
      } finally {
        pendingEditorWrites.delete(busyPathKey(doc.sessionId, doc.path))
      }
      savedAny = true
      const savedStat = await call(window.api.sftp.stat(doc.sessionId, doc.path), { silent: true })
      const liveAfter = readEditorDraft(key, doc.rev)
      const editedDuringSave = liveAfter !== null && liveAfter !== content
      if (editedDuringSave) allSaved = false
      set((s) => {
        const latest = s.editorsByKey[key]
        if (!latest || latest.rev !== doc.rev) return s
        const nextDirty = editedDuringSave
        const updated = savedStat
          ? { ...latest, content, size: savedStat.size, mtime: savedStat.mtime, dirty: nextDirty }
          : { ...latest, content, dirty: nextDirty }
        return { editorsByKey: { ...s.editorsByKey, [key]: updated } }
      })
      // 对齐常挂实例的保存点：写入成功且实例文本与写入内容一致时清掉脏标记
      markEditorDraftSaved(key, doc.rev, content)
      invalidateDir(doc.sessionId, remoteDirname(doc.path))
    }
    if (savedAny) {
      get().bumpTree()
      void get().refreshRemote()
    }
    return allSaved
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
