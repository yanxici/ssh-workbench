import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { fileTabKey, LARGE_LOG_LIMIT, OPEN_EDITOR_SLOW_MS, upsertEditorTab } from './constants'
import type { SftpState } from './types'

/**
 * 同一时刻只可能有一个 openEditor 在等，所以用单例定时器。
 * 新的打开、用户取消、关闭编辑器都统一走 clearOpeningEditorTimer()，
 * 避免「换了文件但旧定时器迟到，把新占位又置成 slow」。
 */
let openingEditorTimer: ReturnType<typeof setTimeout> | null = null

function clearOpeningEditorTimer(): void {
  if (openingEditorTimer !== null) {
    clearTimeout(openingEditorTimer)
    openingEditorTimer = null
  }
}

/** 远程编辑器：打开 / 取消打开 / 关闭 / 标签管理 / 重新载入 / 多标签切换 */
export type SftpEditorSlice = Pick<
  SftpState,
  | 'openEditor'
  | 'cancelOpeningEditor'
  | 'closeEditor'
  | 'removeEditorTab'
  | 'reloadEditor'
  | 'updateEditorDraft'
  | 'activateEditorTab'
  | 'requestCloseEditorTab'
  | 'closeEditorTab'
>

export const createSftpEditorSlice: StateCreator<SftpState, [], [], SftpEditorSlice> = (
  set,
  get
) => ({
  openEditor: async (sessionId, path, force) => {
    if (!sessionId) return
    const readStartedAt = performance.now()
    const current = get().editing
    const editSeqAtStart = get().editorEditSeq
    const key = fileTabKey(sessionId, path)
    /*
     * 同一个文件再点一次只切回标签，不重新读盘。
     * 多标签时：已在 editorsByKey 里的文件直接激活，不覆盖未保存草稿。
     */
    if (!force && current && current.sessionId === sessionId && current.path === path) {
      set({ activeEditorKey: key, activeLogKey: null, editorTabActive: true, open: false, pendingEditorOpen: null })
      return
    }
    if (!force && get().editorsByKey[key]) {
      const existing = get().editorsByKey[key]
      set({
        editing: existing,
        activeEditorKey: key,
        activeLogKey: null,
        editorTabActive: true,
        editorDirty: existing.dirty === true,
        open: false,
        pendingEditorOpen: null
      })
      return
    }
    const opening = get().openingEditor
    if (opening && opening.sessionId === sessionId && opening.path === path) return
    if (!force && get().editorDirty && current) {
      set({
        editorTabActive: true,
        open: false,
        pendingEditorOpen: { sessionId, path }
      })
      return
    }
    const seq = get().openEditorSeq + 1
    clearOpeningEditorTimer()
    set({
      openEditorSeq: seq,
      pendingEditorOpen: null,
      openingEditor: { sessionId, path, slow: false }
    })
    openingEditorTimer = setTimeout(() => {
      openingEditorTimer = null
      if (get().openEditorSeq !== seq) return
      set((s) =>
        s.openingEditor ? { openingEditor: { ...s.openingEditor, slow: true } } : s
      )
    }, OPEN_EDITOR_SLOW_MS)
    try {
      if (typeof window.api.sftp.stat === 'function') {
        const fileStat = await call(window.api.sftp.stat(sessionId, path), { silent: true })
        if (get().openEditorSeq !== seq) return
        if (fileStat && fileStat.size > LARGE_LOG_LIMIT) {
          await get().openLargeLog(sessionId, path, seq)
          return
        }
      }
      const read = await call(window.api.sftp.beginReadText(sessionId, path), {
        errorTitle: tNow('files.ui.err.openFile')
      })
      if (get().openEditorSeq !== seq) {
        if (read?.streamId) {
          void call(window.api.sftp.cancelReadText(read.streamId), { silent: true })
        }
        return
      }
      if (read !== null && get().editorEditSeq !== editSeqAtStart && get().editing) {
        if (read.streamId) {
          void call(window.api.sftp.cancelReadText(read.streamId), { silent: true })
        }
        set({
          editorTabActive: true,
          open: false,
          pendingEditorOpen: { sessionId, path }
        })
        return
      }
      if (read !== null) {
        if (current?.streamId && current.streamId !== read.streamId) {
          void call(window.api.sftp.cancelReadText(current.streamId), { silent: true })
        }
        const newEditor = {
          sessionId,
          path,
          content: read.content,
          encoding: read.encoding,
          size: read.size,
          mtime: read.mtime,
          received: read.received,
          loading: !read.done,
          streamId: read.streamId,
          readMode: read.mode,
          fallbackReason: read.fallbackReason,
          rev: seq,
          dirty: false
        }
        set((s) => ({
          editing: newEditor,
          editorsByKey: { ...s.editorsByKey, [key]: newEditor },
          activeEditorKey: key,
          activeLogKey: null,
          editorTabs: upsertEditorTab(s.editorTabs, { sessionId, path }),
          editorTabActive: true,
          editorDirty: false,
          editorConflict: null,
          editorReadMs: Math.round(performance.now() - readStartedAt),
          open: false
        }))
      }
    } finally {
      if (get().openEditorSeq === seq) {
        clearOpeningEditorTimer()
        set({ openingEditor: null })
      }
    }
  },

  cancelOpeningEditor: () => {
    clearOpeningEditorTimer()
    set((s) => ({ openEditorSeq: s.openEditorSeq + 1, openingEditor: null }))
  },

  closeEditor: () => {
    const current = get().editing
    const streamId = current?.streamId
    if (streamId) void call(window.api.sftp.cancelReadText(streamId), { silent: true })
    clearOpeningEditorTimer()
    if (!current) {
      set({ editing: null, activeEditorKey: null, editorTabActive: false, openingEditor: null, pendingEditorOpen: null })
      return
    }
    const key = fileTabKey(current.sessionId, current.path)
    set((s) => {
      const nextByKey = { ...s.editorsByKey }
      delete nextByKey[key]
      const nextTabs = s.editorTabs.filter(
        (x) => !(x.sessionId === current.sessionId && x.path === current.path)
      )
      return {
        openEditorSeq: s.openEditorSeq + 1,
        editing: null,
        editorsByKey: nextByKey,
        activeEditorKey: null,
        editorTabs: nextTabs,
        editorTabActive: false,
        editorDirty: false,
        editorConflict: null,
        pendingEditorOpen: null,
        openingEditor: null
      }
    })
  },

  removeEditorTab: (sessionId, path) => {
    const current = get().editing
    if (current?.sessionId === sessionId && current.path === path) {
      get().closeEditor()
      return
    }
    const key = fileTabKey(sessionId, path)
    set((s) => {
      const nextByKey = { ...s.editorsByKey }
      delete nextByKey[key]
      return {
        editorsByKey: nextByKey,
        editorTabs: s.editorTabs.filter((x) => !(x.sessionId === sessionId && x.path === path))
      }
    })
  },

  reloadEditor: () => {
    const current = get().editing
    if (!current) return
    if (get().editorDirty) {
      set({
        editorTabActive: true,
        pendingEditorOpen: { sessionId: current.sessionId, path: current.path }
      })
      return
    }
    void get().openEditor(current.sessionId, current.path, true)
  },

  updateEditorDraft: (key, content, dirty) => {
    set((s) => {
      const editor = s.editorsByKey[key]
      if (!editor) return s
      const updated = { ...editor, content, dirty }
      const nextByKey = { ...s.editorsByKey, [key]: updated }
      const nextEditing = s.activeEditorKey === key ? updated : s.editing
      const nextDirty = s.activeEditorKey === key ? dirty : s.editorDirty
      return {
        editorsByKey: nextByKey,
        editing: nextEditing,
        editorDirty: nextDirty
      }
    })
  },

  activateEditorTab: (key) => {
    const editor = get().editorsByKey[key]
    if (!editor) return
    set({
      editing: editor,
      activeEditorKey: key,
      activeLogKey: null,
      editorTabActive: true,
      editorDirty: editor.dirty === true,
      open: false
    })
  },

  requestCloseEditorTab: (key) => {
    const targetKey = key ?? get().activeEditorKey
    if (!targetKey) return
    const editor = get().editorsByKey[targetKey]
    if (!editor) return
    if (editor.dirty) {
      set((s) => ({
        editing: editor,
        activeEditorKey: targetKey,
        activeLogKey: null,
        editorTabActive: true,
        editorDirty: true,
        editorCloseRequest: s.editorCloseRequest + 1
      }))
      return
    }
    get().closeEditorTab(targetKey)
  },

  closeEditorTab: (key) => {
    const editor = get().editorsByKey[key]
    if (!editor) return
    if (editor.streamId) {
      void call(window.api.sftp.cancelReadText(editor.streamId), { silent: true })
    }
    set((s) => {
      const nextByKey = { ...s.editorsByKey }
      delete nextByKey[key]
      const nextTabs = s.editorTabs.filter(
        (x) => !(x.sessionId === editor.sessionId && x.path === editor.path)
      )
      const wasActive = s.activeEditorKey === key
      let nextActiveKey = s.activeEditorKey
      let nextEditing = s.editing
      let nextDirty = s.editorDirty
      if (wasActive) {
        const idx = s.editorTabs.findIndex(
          (x) => x.sessionId === editor.sessionId && x.path === editor.path
        )
        const fallbackIdx = idx > 0 ? idx - 1 : nextTabs.length > 0 ? 0 : -1
        if (fallbackIdx >= 0 && fallbackIdx < nextTabs.length) {
          const fallback = nextTabs[fallbackIdx]
          const fallbackKey = fileTabKey(fallback.sessionId, fallback.path)
          const fallbackEditor = nextByKey[fallbackKey]
          if (fallbackEditor) {
            nextActiveKey = fallbackKey
            nextEditing = fallbackEditor
            nextDirty = fallbackEditor.dirty === true
          } else {
            nextActiveKey = null
            nextEditing = null
            nextDirty = false
          }
        } else {
          nextActiveKey = null
          nextEditing = null
          nextDirty = false
        }
      }
      return {
        editorsByKey: nextByKey,
        editorTabs: nextTabs,
        activeEditorKey: nextActiveKey,
        editing: nextEditing,
        editorDirty: nextDirty,
        editorTabActive: nextActiveKey !== null
      }
    })
  }
})
