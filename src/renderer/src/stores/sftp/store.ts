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
  editorTabs: [],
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
  /*
   * 会话在打开文件或删除目录途中被直接关掉：迟到的 IPC 回包可能永远不来，
   * 必须立刻解掉属于该会话的占位与行锁。否则重连复用会话 id 后，
   * 同名路径会一上线就顶着「打开中 / 删除中」。
   */
  if (state.openingEditor?.sessionId === sessionId) state.cancelOpeningEditor()
  const prefix = `${sessionId}:`
  if (state.busyPaths.some((key) => key.startsWith(prefix))) {
    useSftpStore.setState((s) => ({
      busyPaths: s.busyPaths.filter((key) => !key.startsWith(prefix))
    }))
  }
  /*
   * 同时清掉属于该会话的编辑器/大日志/定位/冲突残留。
   * 会话关掉后这些数据既读不回来，也会让标签栏留下点击即报错的死标签；
   * 大日志的 Tail Follow 定时器还会一直对着已关闭会话轮询 stat。
   * 有未保存修改的当前文档保留，避免关会话顺手把用户改动丢了。
   */
  useSftpStore.setState((s) => {
    const dirtyTab =
      s.editorDirty && s.editing?.sessionId === sessionId ? s.editing.path : null
    const next: Partial<SftpState> = {}
    if (s.largeLog?.sessionId === sessionId) next.largeLog = null
    if (s.revealRequest?.sessionId === sessionId) next.revealRequest = null
    if (s.editorConflict?.sessionId === sessionId) next.editorConflict = null
    const filteredTabs = s.editorTabs.filter(
      (t) => t.sessionId !== sessionId || t.path === dirtyTab
    )
    if (filteredTabs.length !== s.editorTabs.length) next.editorTabs = filteredTabs
    if (s.editing?.sessionId === sessionId && !s.editorDirty) {
      next.editing = null
      next.editorTabActive = false
      next.pendingEditorOpen = null
    }
    return next
  })
})
