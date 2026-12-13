import { create, type StateCreator } from 'zustand'
import { onSessionClosed } from '@/lib/sessionLifecycle'
import { createSftpNavSlice } from './navSlice'
import { createSftpUploadSlice } from './uploadSlice'
import { createSftpProgressSlice } from './progressSlice'
import { createSftpEditorSlice } from './editorSlice'
import { createSftpEditorSaveSlice } from './editorSaveSlice'
import { createSftpLargeLogSlice } from './largeLogSlice'
import { createSftpFileOpsSlice } from './fileOpsSlice'
import { fileTabKey, upsertEditorTab } from './constants'
import type { RemoteEditing, SftpState } from './types'

type SftpSet = Parameters<StateCreator<SftpState>>[0]

/*
 * editing / editorDirty 是给旧调用方（保存链路、回归脚本）的兼容镜像。
 * 只在这一处推导，slice 不手写：每个 set 各自维护一份时，漏一处就和
 * editorsByKey 分叉（切标签后保存写错文件、圆点不灭）。
 * key 已不在 editorTabs 里的视为孤儿，不再当作激活文档。
 */
function activeEditorOf(s: SftpState): RemoteEditing | null {
  const key = s.activeEditorKey
  if (!key) return null
  const listed = s.editorTabs.some((t) => fileTabKey(t.sessionId, t.path) === key)
  return listed ? (s.editorsByKey[key] ?? null) : null
}

/*
 * 兼容旧的单文档写法：调用方（旧代码 / 回归脚本）直接 setState({ editing }) 或
 * setState({ editorDirty }) 时，把它落成真实的标签状态，而不是被下面的推导覆盖掉。
 * 补丁里同时带了 activeEditorKey / editorsByKey 说明调用方已在用多标签模型，原样推导。
 */
function adoptLegacyPatch(s: SftpState, patch: Partial<SftpState>): Partial<SftpState> {
  if ('activeEditorKey' in patch || 'editorsByKey' in patch) return patch
  const hasEditing = 'editing' in patch
  if (!hasEditing && !('editorDirty' in patch)) return patch
  if (hasEditing && !patch.editing) return { ...patch, activeEditorKey: null }
  const base = hasEditing ? patch.editing : activeEditorOf(s)
  if (!base) return patch
  const doc = 'editorDirty' in patch ? { ...base, dirty: patch.editorDirty === true } : base
  const key = fileTabKey(doc.sessionId, doc.path)
  const tabs = patch.editorTabs ?? s.editorTabs
  const listed = tabs.some((t) => t.sessionId === doc.sessionId && t.path === doc.path)
  return {
    ...patch,
    editorsByKey: { ...s.editorsByKey, [key]: doc },
    editorTabs: listed ? tabs : upsertEditorTab(tabs, { sessionId: doc.sessionId, path: doc.path }),
    activeEditorKey: key
  }
}

/**
 * 包一层 set：任何改动（slice 内部与外部 setState 都走这里）在同一次提交里
 * 回写兼容镜像，不产生中间态通知。
 */
function withActiveMirror(rawSet: SftpSet): SftpSet {
  const wrapped: SftpSet = (partial, replace) => {
    const updater = (s: SftpState): SftpState | Partial<SftpState> => {
      const raw = typeof partial === 'function' ? partial(s) : partial
      if (raw === s) return s
      const patch = adoptLegacyPatch(s, raw)
      const editing = activeEditorOf({ ...s, ...patch })
      return { ...patch, editing, editorDirty: Boolean(editing?.dirty) }
    }
    if (replace === true) {
      rawSet((s) => updater(s) as SftpState, true)
    } else {
      rawSet(updater)
    }
  }
  return wrapped
}

/**
 * SFTP store 本体：初始状态 + 按领域组合的 slice。
 * 门面 `stores/sftpStore.ts` 只做再导出；子模块一律不反向依赖门面。
 */
export const useSftpStore = create<SftpState>()((rawSet, get, api) => {
  const set = withActiveMirror(rawSet)
  /*
   * 外部 useSftpStore.setState 也走同一层包装：否则直接注入的 editing/editorDirty
   * 会在下一次内部 set 时被推导结果悄悄覆盖。create 在本工厂返回后才把 api 拷到 hook 上。
   */
  api.setState = set
  return {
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
    editorsByKey: {},
    editing: null,
    editorDirty: false,
    activeEditorKey: null,
    editorTabs: [],
    logsByKey: {},
    logTabs: [],
    activeLogKey: null,
    largeLog: null,
    editorConflict: null,
    editorReadMs: 0,
    editorCloseRequest: 0,
    editorTabsLimitRequest: null,
    confirmEditorTabsLimit: (expected) => {
      const req = get().editorTabsLimitRequest
      if (!req || req !== expected) return
      set({ editorTabsLimitRequest: null })
      // 提交阶段再原子淘汰最旧脏标签，避免远端读取失败时提前删掉草稿
      void get().openEditor(req.pending.sessionId, req.pending.path, { evictOldest: true })
    },
    cancelEditorTabsLimit: () => set({ editorTabsLimitRequest: null }),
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

    clearActiveWorkspaceFileTab: () => set({ activeEditorKey: null, activeLogKey: null }),

    ...createSftpNavSlice(set, get, api),
    ...createSftpUploadSlice(set, get, api),
    ...createSftpProgressSlice(set, get, api),
    ...createSftpEditorSlice(set, get, api),
    ...createSftpEditorSaveSlice(set, get, api),
    ...createSftpLargeLogSlice(set, get, api),
    ...createSftpFileOpsSlice(set, get, api)
  }
})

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
   * 清理属于该会话的编辑器/大日志标签。
   * 有未保存修改的编辑器一律保留（不止当前激活的那个），否则断线一次就丢草稿；
   * 用户仍可在标签上自行保存（重连后）或放弃。
   */
  useSftpStore.setState((s) => {
    const next: Partial<SftpState> = {}
    if (s.revealRequest?.sessionId === sessionId) next.revealRequest = null
    if (s.editorConflict?.sessionId === sessionId) next.editorConflict = null
    const drop = (e: RemoteEditing): boolean => e.sessionId === sessionId && !e.dirty
    const nextEditorsByKey = { ...s.editorsByKey }
    let editorsByKeyChanged = false
    for (const key in nextEditorsByKey) {
      if (drop(nextEditorsByKey[key])) {
        delete nextEditorsByKey[key]
        editorsByKeyChanged = true
      }
    }
    if (editorsByKeyChanged) next.editorsByKey = nextEditorsByKey
    const filteredTabs = s.editorTabs.filter(
      (t) => nextEditorsByKey[fileTabKey(t.sessionId, t.path)] !== undefined || t.sessionId !== sessionId
    )
    if (filteredTabs.length !== s.editorTabs.length) next.editorTabs = filteredTabs
    if (s.activeEditorKey && !nextEditorsByKey[s.activeEditorKey]) {
      next.activeEditorKey = null
      next.pendingEditorOpen = null
    }
    // 大日志没有脏状态，属于该会话的全部清理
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
    }
    // 兼容镜像由 withActiveMirror（api.setState 已接入）统一回写
    return next
  })
})
