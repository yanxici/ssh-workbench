import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { fileTabKey, LARGE_LOG_LIMIT, OPEN_EDITOR_SLOW_MS, upsertEditorTab } from './constants'
import type { SftpState } from './types'

/*
 * 编辑器实例版本号（全局单调，所有 rev 都从这里取）。
 * 主区对已打开的标签按 key 常挂、只切 hidden，rev 是 <RemoteEditor> key 的一部分：
 * 只有「读到新内容」（首次打开 / 重新载入）才换新 rev 重建实例，旧实例在途的保存回包
 * 按 rev 认领文档，认不出新实例，就不会清掉新实例的脏标、也不会把它关掉。
 * 切标签绝不能换 rev：key 一变就会卸载重挂，滚动位置 / 光标 / 撤销栈全丢，
 * 后台期间推迟的横向宽度回收也无从补做。
 */
let editorRev = 0
function nextEditorRev(): number {
  editorRev += 1
  return editorRev
}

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
     * 多标签时：已打开的标签直接激活，不覆盖未保存草稿；
     * 只认仍在 editorTabs 里的文档，被挤出上限的孤儿条目要重新读取。
     */
    if (!force && current && current.sessionId === sessionId && current.path === path) {
      set({ activeEditorKey: key, activeLogKey: null, open: false, pendingEditorOpen: null })
      return
    }
    const listed = get().editorTabs.some((t) => t.sessionId === sessionId && t.path === path)
    if (!force && listed && get().editorsByKey[key]) {
      set((s) => {
        const doc = s.editorsByKey[key]
        const nextByKey =
          doc && s.activeEditorKey !== key
            ? { ...s.editorsByKey, [key]: { ...doc, rev: nextEditorRev() } }
            : s.editorsByKey
        return {
          editorsByKey: nextByKey,
          activeEditorKey: key,
          activeLogKey: null,
          open: false,
          pendingEditorOpen: null
        }
      })
      return
    }
    const opening = get().openingEditor
    if (opening && opening.sessionId === sessionId && opening.path === path) return
    if (!force && get().editorDirty && current) {
      set({
        activeLogKey: null,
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
          rev: nextEditorRev(),
          dirty: false
        }
        set((s) => ({
          editorsByKey: { ...s.editorsByKey, [key]: newEditor },
          activeEditorKey: key,
          activeLogKey: null,
          editorTabs: upsertEditorTab(s.editorTabs, { sessionId, path }),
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
      set((s) => ({
        openEditorSeq: s.openEditorSeq + 1,
        activeEditorKey: null,
        openingEditor: null,
        pendingEditorOpen: null
      }))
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
        editorsByKey: nextByKey,
        activeEditorKey: null,
        editorTabs: nextTabs,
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
      return {
        editorsByKey: { ...s.editorsByKey, [key]: updated }
      }
    })
  },

  activateEditorTab: (key) => {
    const editor = get().editorsByKey[key]
    if (!editor) return
    set({ activeEditorKey: key, activeLogKey: null, open: false })
  },

  requestCloseEditorTab: (key) => {
    const targetKey = key ?? get().activeEditorKey
    if (!targetKey) return
    const editor = get().editorsByKey[targetKey]
    if (!editor) return
    if (editor.dirty) {
      set((s) => ({
        activeEditorKey: targetKey,
        activeLogKey: null,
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
          } else {
            nextActiveKey = null
          }
        } else {
          nextActiveKey = null
        }
      }
      // 回退到的相邻标签本就常挂着，直接切到前台，不换实例
      return {
        editorsByKey: nextByKey,
        editorTabs: nextTabs,
        activeEditorKey: nextActiveKey
      }
    })
  }
})
