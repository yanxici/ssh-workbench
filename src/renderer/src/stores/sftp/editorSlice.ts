import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { LARGE_LOG_LIMIT, OPEN_EDITOR_SLOW_MS, upsertEditorTab } from './constants'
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

/** 远程编辑器：打开 / 取消打开 / 关闭 / 标签管理 / 重新载入 */
export type SftpEditorSlice = Pick<
  SftpState,
  'openEditor' | 'cancelOpeningEditor' | 'closeEditor' | 'removeEditorTab' | 'reloadEditor'
>

export const createSftpEditorSlice: StateCreator<SftpState, [], [], SftpEditorSlice> = (
  set,
  get
) => ({
  openEditor: async (sessionId, path, force) => {
    if (!sessionId) return
    const readStartedAt = performance.now()
    const current = get().editing
    // 记下发起时的编辑版本：force（重新载入/放弃）允许丢掉点击那一刻的改动，
    // 但发起之后只要有新的用户输入，版本号就会变，迟到的读取结果不能再覆盖。
    const editSeqAtStart = get().editorEditSeq
    /*
     * 同一个文件再点一次只切回标签，不重新读盘。
     * 否则用户双击同一个文件（或从两个入口各点一次）就会把未保存内容
     * 替换成远端旧版本 —— 看起来像「编辑器自己回滚了」。
     */
    if (!force && current && current.sessionId === sessionId && current.path === path) {
      // 用户又点了当前文件，隐含「我还在这个文件上」——挂起的其他文件请求作废
      set({ editorTabActive: true, open: false, pendingEditorOpen: null })
      return
    }
    /*
     * 同一个目标还在读：直接忽略。
     * 第一次点击已经占住了 openingEditor，重复双击不该再发一条 beginReadText
     * —— 慢链路上两次读互相拖慢，后到的那条还会白白占掉一个流。
     */
    const opening = get().openingEditor
    if (opening && opening.sessionId === sessionId && opening.path === path) return
    /*
     * 未保存内容不能静默丢掉。先把编辑器切到前台并挂起这次打开请求，
     * 由编辑器内的确认条让用户选「保存并打开 / 放弃并打开 / 取消」。
     */
    if (!force && get().editorDirty && current) {
      set({
        editorTabActive: true,
        open: false,
        pendingEditorOpen: { sessionId, path }
      })
      return
    }
    /*
     * 先占住序号与 openingEditor，再发 stat。
     * 之前 stat 排在锁前面：慢链路双击大文件会并发两轮 stat + openLargeLog；
     * 先点慢大文件再点快小文件时，大文件的 stat 晚归还会把刚打开的小文件盖掉。
     */
    const seq = get().openEditorSeq + 1
    clearOpeningEditorTimer()
    /*
     * 0ms 就要有反馈：入口行的转圈、标签条上的占位都读这一个字段。
     * slow 隔 180ms 才置位 —— 小文件在这之前就读完了，主工作区不会闪遮罩。
     */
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
        // stat 回来时若已被更晚的点击接管，交给新调用，绝不覆盖
        if (get().openEditorSeq !== seq) return
        if (fileStat && fileStat.size > LARGE_LOG_LIMIT) {
          await get().openLargeLog(sessionId, path, seq)
          return
        }
      }
      const read = await call(window.api.sftp.beginReadText(sessionId, path), {
        errorTitle: tNow('files.ui.err.openFile')
      })
      // 慢文件后到就把快文件盖掉了：只认最后一次点击
      if (get().openEditorSeq !== seq) {
        if (read?.streamId) {
          void call(window.api.sftp.cancelReadText(read.streamId), { silent: true })
        }
        return
      }
      /*
       * 读取期间用户在当前文档里继续编辑（A 未改动 → 点开 B → B 读取途中改了 A）：
       * 这时不能让 B 的迟到结果直接覆盖 A，否则刚敲的内容连同脏标记一起消失。
       * 挂起这次打开，交给编辑器里的确认条处理。
       */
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
        set({
          editing: {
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
            rev: seq
          },
          editorTabs: upsertEditorTab(get().editorTabs, { sessionId, path }),
          editorTabActive: true,
          editorDirty: false,
          editorConflict: null,
          editorReadMs: Math.round(performance.now() - readStartedAt),
          // 编辑器是主工作区的文件标签页，文件管理面板让位，不再压在终端上面
          open: false
        })
      }
    } finally {
      /*
       * 只收自己那一号。期间若已经开了别的文件（或被取消、被关闭），
       * openingEditor 和定时器都归新的一次调用所有，这里不能替它清掉。
       */
      if (get().openEditorSeq === seq) {
        clearOpeningEditorTimer()
        set({ openingEditor: null })
      }
    }
  },

  cancelOpeningEditor: () => {
    // 递增 seq：迟到的 beginReadText 回来后只走 cancelReadText，绝不覆盖界面
    clearOpeningEditorTimer()
    set((s) => ({ openEditorSeq: s.openEditorSeq + 1, openingEditor: null }))
  },

  closeEditor: () => {
    const current = get().editing
    const streamId = current?.streamId
    if (streamId) void call(window.api.sftp.cancelReadText(streamId), { silent: true })
    clearOpeningEditorTimer()
    set((s) => ({
      openEditorSeq: s.openEditorSeq + 1,
      editing: null,
      editorTabs: current
        ? s.editorTabs.filter(
            (x) => !(x.sessionId === current.sessionId && x.path === current.path)
          )
        : s.editorTabs,
      editorTabActive: false,
      editorDirty: false,
      editorConflict: null,
      pendingEditorOpen: null,
      openingEditor: null
    }))
  },

  removeEditorTab: (sessionId, path) => {
    const current = get().editing
    if (current?.sessionId === sessionId && current.path === path) {
      get().closeEditor()
      return
    }
    set((s) => ({
      editorTabs: s.editorTabs.filter((x) => !(x.sessionId === sessionId && x.path === path))
    }))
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
  }
})
