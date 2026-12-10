import { create } from 'zustand'
import { onSessionClosed } from '@/lib/sessionLifecycle'
import { createSftpNavSlice } from './navSlice'
import { createSftpUploadSlice } from './uploadSlice'
import { createSftpProgressSlice } from './progressSlice'
import { createSftpEditorSlice } from './editorSlice'
import { createSftpEditorSaveSlice } from './editorSaveSlice'
import { createSftpLargeLogSlice } from './largeLogSlice'
import { createSftpFileOpsSlice } from './fileOpsSlice'
import type { SftpState } from './types'

/**
 * SFTP store 本体：初始状态 + 按领域组合的 slice。
 * 门面 `stores/sftpStore.ts` 只做再导出；子模块一律不反向依赖门面。
 */
export const useSftpStore = create<SftpState>()((set, get, api) => ({
  open: false,
  sessionId: null,
  sessionTitle: '',

  localDir: '',
  localFiles: [],
  localLoading: false,
  localSel: [],

  remoteDir: '',
  remoteFiles: [],
  remoteLoading: false,
  remoteSel: [],

  transfers: [],
  dockCollapsed: false,
  dockClosed: false,
  editing: null,
  editorsByKey: {},
  activeEditorKey: null,
  editorTabs: [],
  logsByKey: {},
  logTabs: [],
  activeLogKey: null,
  largeLog: null,
  editorTabActive: false,
  editorDirty: false,
  editorConflict: null,
  editorReadMs: 0,
  editorCloseRequest: 0,
  pendingEditorOpen: null,
  openingEditor: null,
  busyPaths: [],
  treeVersion: 0,
  revealRequest: null,

  uploadRequest: null,

  openForSeq: 0,
  navLocalSeq: 0,
  navRemoteSeq: 0,
  openEditorSeq: 0,
  editorEditSeq: 0,

  modeBySession: {},

  clearActiveWorkspaceFileTab: () => set({ activeEditorKey: null, activeLogKey: null, editorTabActive: false }),

  ...createSftpNavSlice(set, get, api),
  ...createSftpUploadSlice(set, get, api),
  ...createSftpProgressSlice(set, get, api),
  ...createSftpEditorSlice(set, get, api),
  ...createSftpEditorSaveSlice(set, get, api),
  ...createSftpLargeLogSlice(set, get, api),
  ...createSftpFileOpsSlice(set, get, api)
}))

/*
 * 会话关闭时清掉文件通道模式。
 * id 复用后残留的 'shell' 会让新会话一上线就顶着兼容角标。
 * 这里只接管 close 清理，sftp→firmware 的业务依赖保持不变。
 */
onSessionClosed((sessionId) => {
  const state = useSftpStore.getState()
  state.clearMode(sessionId)
  if (state.openingEditor?.sessionId === sessionId) state.cancelOpeningEditor()
  const prefix = `${sessionId}:`
  if (state.busyPaths.some((key) => key.startsWith(prefix))) {
    useSftpStore.setState((s) => ({
      busyPaths: s.busyPaths.filter((key) => !key.startsWith(prefix))
    }))
  }
  /*
   * 清理属于该会话的编辑器/大日志标签（保留脏编辑器以免丢失未保存修改）。
   * editorsByKey / logsByKey 中所有匹配的 sessionId 都要清理，避免悬空引用。
   */
  useSftpStore.setState((s) => {
    const dirtyTab =
      s.editorDirty && s.editing?.sessionId === sessionId ? s.editing.path : null
    const next: Partial<SftpState> = {}
    if (s.revealRequest?.sessionId === sessionId) next.revealRequest = null
    if (s.editorConflict?.sessionId === sessionId) next.editorConflict = null
    // 清理编辑器标签（保留脏的当前文档）
    const nextEditorsByKey = { ...s.editorsByKey }
    let editorsByKeyChanged = false
    for (const key in nextEditorsByKey) {
      if (nextEditorsByKey[key].sessionId === sessionId && nextEditorsByKey[key].path !== dirtyTab) {
        delete nextEditorsByKey[key]
        editorsByKeyChanged = true
      }
    }
    if (editorsByKeyChanged) next.editorsByKey = nextEditorsByKey
    const filteredTabs = s.editorTabs.filter(
      (t) => t.sessionId !== sessionId || t.path === dirtyTab
    )
    if (filteredTabs.length !== s.editorTabs.length) next.editorTabs = filteredTabs
    if (s.editing?.sessionId === sessionId && !s.editorDirty) {
      next.editing = null
      next.activeEditorKey = null
      next.editorTabActive = false
      next.pendingEditorOpen = null
    } else if (s.editing?.sessionId === sessionId && s.editorDirty) {
      const currentKey = `${sessionId}\0${s.editing.path}`
      if (s.activeEditorKey === currentKey && !nextEditorsByKey[currentKey]) {
        next.activeEditorKey = null
        next.editorTabActive = false
      }
    }
    // 清理大日志标签（全部清理，大日志无脏状态）
    const nextLogsByKey = { ...s.logsByKey }
    let logsByKeyChanged = false
    for (const key in nextLogsByKey) {
      if (nextLogsByKey[key].sessionId === sessionId) {
        delete nextLogsByKey[key]
        logsByKeyChanged = true
      }
    }
    if (logsByKeyChanged) next.logsByKey = nextLogsByKey
    const filteredLogTabs = s.logTabs.filter((t) => t.sessionId !== sessionId)
    if (filteredLogTabs.length !== s.logTabs.length) next.logTabs = filteredLogTabs
    if (s.largeLog?.sessionId === sessionId) {
      next.largeLog = null
      next.activeLogKey = null
      next.editorTabActive = false
    }
    return next
  })
})
