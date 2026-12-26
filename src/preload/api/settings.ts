import { IPC } from '@shared/ipc'
import type {
  AppSettings,
  ErrorEntry,
  ErrorLogStats,
  ExportHighlightRulesResult,
  HighlightRule,
  ImportHighlightRulesResult,
  IpcResult,
  NativeEditorSearchResult,
  RuntimeLogSnapshot,
  StorePaths,
  TaskNotifyPayload,
  UpdateStatus,
  WinCloseReplyInput
} from '@shared/types'
import { invoke, invokeRaw } from './ipc'

export const settingsApi = {
  get: (): Promise<IpcResult<AppSettings>> => invoke(IPC.SETTINGS_GET),
  set: (patch: Partial<AppSettings>): Promise<IpcResult<AppSettings>> =>
    invoke(IPC.SETTINGS_SET, patch),
  paths: (): Promise<IpcResult<StorePaths>> => invoke(IPC.STORE_PATHS),
  exportHighlight: (rules: HighlightRule[]): Promise<IpcResult<ExportHighlightRulesResult>> =>
    invoke(IPC.HIGHLIGHT_EXPORT, rules),
  importHighlight: (): Promise<IpcResult<ImportHighlightRulesResult>> =>
    invoke(IPC.HIGHLIGHT_IMPORT)
}


export const errorsApi = {
  list: (): Promise<IpcResult<ErrorEntry[]>> => invoke(IPC.ERR_LIST),
  stats: (): Promise<IpcResult<ErrorLogStats>> => invoke(IPC.ERR_STATS),
  clear: (): Promise<IpcResult<void>> => invoke(IPC.ERR_CLEAR),
  remove: (id: string): Promise<IpcResult<void>> => invoke(IPC.ERR_DELETE, id),
  export: (): Promise<
    IpcResult<{ canceled: true } | { canceled: false; path: string; bytes: number }>
  > => invoke(IPC.ERR_EXPORT),
  readRuntimeLog: (): Promise<IpcResult<RuntimeLogSnapshot>> => invoke(IPC.ERR_RUNTIME_READ),
  clearRuntimeLog: (): Promise<IpcResult<void>> => invoke(IPC.ERR_RUNTIME_CLEAR),
  /** 渲染层异常上报：窗口崩溃、React 渲染错误、未捕获 Promise 等 */
  report: (input: { source: string; title: string; detail?: string }): Promise<IpcResult<unknown>> =>
    invoke(IPC.ERR_REPORT, input)
}

/** 一键诊断包：应用信息 + 错误日志 + 设置 + 启动日志打成 zip（给研发排障） */
export const supportApi = {
  exportBundle: (): Promise<
    IpcResult<{ canceled: true } | { canceled: false; path: string; bytes: number }>
  > => invoke(IPC.SUPPORT_BUNDLE)
}

/** 内嵌编辑器：主进程原生查找（大文档），Web Worker 是回退 */

export const editorApi = {
  searchNative: (
    key: string,
    text: string | null,
    query: string,
    caseSensitive: boolean,
    limit: number
  ): Promise<IpcResult<NativeEditorSearchResult>> =>
    invoke(IPC.EDITOR_SEARCH_NATIVE, key, text, query, caseSensitive, limit),
  evict: (key: string): Promise<IpcResult<void>> =>
    invoke(IPC.EDITOR_SEARCH_EVICT, key)
}


export const clipApi = {
  read: (): Promise<IpcResult<string>> => invoke(IPC.CLIP_READ),
  write: (text: string): Promise<IpcResult<void>> => invoke(IPC.CLIP_WRITE, text)
}

/**
 * 取拖进窗口的 File 的真实路径。
 *
 * Electron 32 起 File.path 已被移除，官方给的替代就是 webUtils.getPathForFile，
 * 而且它必须在渲染进程侧调用（拿到的是渲染进程那个 File 对象）。
 * 文件名和内容都不出主进程：trzsz 上传走路径，主进程自己 readFile。
 */

export const winApi = {
  minimize: (): Promise<void> => invokeRaw(IPC.WIN_MINIMIZE),
  toggleMax: (): Promise<void> => invokeRaw(IPC.WIN_TOGGLE_MAX),
  close: (): Promise<void> => invokeRaw(IPC.WIN_CLOSE),
  replyClose: (input: WinCloseReplyInput): Promise<void> => invokeRaw(IPC.WIN_CLOSE_REPLY, input),
  /** 提到前台并聚焦（点系统通知时主进程也会自己调，这里是手动入口） */
  focus: (): Promise<void> => invokeRaw(IPC.WIN_FOCUS),
  /**
   * 窗口当前是否聚焦。
   *
   * 为什么问主进程而不是渲染层的 document.hasFocus()：
   * 渲染层在窗口被遮挡、但 webContents 仍持有焦点的场景下 hasFocus() 会返回
   * false（Chromium 按"页面可见性"算），而我们要判断的是"用户是不是在看别的
   * 应用"—— 那是窗口级语义，只有主进程的 BrowserWindow.isFocused() 说得准。
   */
  isFocused: (): Promise<boolean> => invokeRaw(IPC.WIN_IS_FOCUSED)
}

/**
 * 系统级任务完成通知（Windows 操作中心）。
 *
 * 走 invoke 而不是裸 send：调用方要知道这次到底弹没弹（被去重、被系统关掉
 * 都不算弹了），好在必要时退回应用内 toast。
 */

export const notifyApi = {
  show: (payload: TaskNotifyPayload): Promise<IpcResult<boolean>> =>
    invoke(IPC.NOTIFY_SHOW, payload)
}

/**
 * 应用内更新。
 *
 * 全部走统一的 IpcResult 包装（与其它模块一致），失败原因由主进程
 * 翻成人话，渲染层直接展示，不需要自己解析 electron-updater 的错误码。
 */

export const updateApi = {
  /** 拉当前状态（渲染层首帧对齐，避免错过启动时的检测结果） */
  state: (): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_STATE),
  /** 检查更新；force=true 时忽略「已是最新」的结论重查 */
  check: (force?: boolean): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_CHECK, force),
  /** 下载已发现的更新包 */
  download: (): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_DOWNLOAD),
  /** 退出并安装 */
  install: (): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_INSTALL),
  /** 「稍后」：本会话内收起提示，不安装 */
  later: (): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_INSTALL, { later: true }),
  /** 打开发布页（想手动下载时） */
  openRelease: (): Promise<IpcResult<void>> => invoke(IPC.UPDATE_OPEN_RELEASE),
  openMirror: (): Promise<IpcResult<void>> => invoke(IPC.UPDATE_OPEN_MIRROR)
}

