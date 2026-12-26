import type {
  LocalFile,
  RemoteFile,
  RemoteTextReadMode,
  SftpBackendMode,
  TextEncoding,
  TransferProgressEvent,
  TransferTask
} from '@shared/types'
import type { EditorConflict, EditorTabMeta, UploadResult } from './constants'

/**
 * 单个远程编辑器文档。
 *
 * 大文件只有首个 256KB 存在 `content`，后续块由编辑器直接追加进 CodeMirror；
 * 切走标签时编辑器卸载前才把全文序列化回 content，不在每次按键时 toString。
 */
export interface RemoteEditing {
  sessionId: string
  path: string
  content: string
  encoding: TextEncoding
  size: number
  mtime?: number
  received: number
  loading: boolean
  streamId: string | null
  readMode?: RemoteTextReadMode
  fallbackReason?: string
  /** 每次重新读取递增，供编辑器 key 强制重建文档 */
  rev: number
  /** 未保存修改标记（切标签后保留） */
  dirty?: boolean
  /** 打开/流式解码过程中出现无法识别的乱码字节（lossy decode） */
  decodeErrors?: boolean
  /** 流式续载中断导致仅部分载入（禁止保存，避免截断远端文件） */
  loadError?: boolean
}

export interface SftpState {
  open: boolean
  sessionId: string | null
  sessionTitle: string

  /** 本地（左栏） */
  localDir: string
  localFiles: LocalFile[]
  localLoading: boolean
  localSel: string[]

  /** 远程（右栏） */
  remoteDir: string
  remoteFiles: RemoteFile[]
  remoteLoading: boolean
  remoteSel: string[]

  /** 传输队列 */
  transfers: TransferTask[]
  /** 全局传输进度浮层：折叠为小条 */
  dockCollapsed: boolean
  /** 用户手动关掉了浮层；新任务开始时会自动重新出现 */
  dockClosed: boolean
  setDockCollapsed: (collapsed: boolean) => void
  showDock: () => void
  closeDock: () => void
  dismissTask: (id: string) => void

  /** 远程编辑器 */
  /** 多编辑器标签：key = fileTabKey(sessionId, path)，value 包含草稿与 dirty */
  editorsByKey: Record<string, RemoteEditing>
  /**
   * 兼容镜像：恒等于 editorsByKey[activeEditorKey]（标签不在 editorTabs 里视为无）。
   * 由 store.ts 包装的 set 统一回写，slice 里不要手工维护。
   */
  editing: RemoteEditing | null
  /** 兼容镜像：当前激活编辑器的 Boolean(dirty) */
  editorDirty: boolean
  /** 当前激活的编辑器 key（null = 没有活动编辑器，用户在终端或大日志） */
  activeEditorKey: string | null
  /** 已打开的文件标签（最多 5 个；按打开顺序排列，新标签追加到尾部） */
  editorTabs: EditorTabMeta[]
  /** 多大日志标签：key = fileTabKey(sessionId, path) */
  logsByKey: Record<string, {
    sessionId: string
    path: string
    /** 按 '\n' 切开的行；末元素可能是不完整的尾行（或空串） */
    lines: string[]
    /** 缓冲区字符数（近似字节，用于 8MB 上限） */
    chars: number
    encoding: TextEncoding
    /** 窗口起点字节偏移 */
    offset: number
    /** 窗口终点字节偏移；-1 表示因截断尾部而未知（不再增量追尾） */
    end: number
    size: number
    mtime: number
    loading: boolean
    following: boolean
    /** 每次内容变化递增：视图据此做滚动锚定，追尾晚归据此丢弃过期结果 */
    rev: number
    lastOp: 'open' | 'head' | 'tail' | 'up' | 'append'
    /** lastOp 为 up 时插入到原首行之前的行数 */
    added: number
  }>
  /** 大日志标签顺序数组（按打开顺序，配合 logsByKey） */
  logTabs: Array<{ key: string; sessionId: string; path: string; name: string }>
  /** 当前激活的大日志 key（null = 没有活动大日志） */
  activeLogKey: string | null
  /** 超过 32MB 的只读大日志窗口（向后兼容字段，同步自 logsByKey[activeLogKey]） */
  largeLog: {
    sessionId: string
    path: string
    /** 按 '\n' 切开的行；末元素可能是不完整的尾行（或空串） */
    lines: string[]
    /** 缓冲区字符数（近似字节，用于 8MB 上限） */
    chars: number
    encoding: TextEncoding
    /** 窗口起点字节偏移 */
    offset: number
    /** 窗口终点字节偏移；-1 表示因截断尾部而未知（不再增量追尾） */
    end: number
    size: number
    mtime: number
    loading: boolean
    following: boolean
    /** 每次内容变化递增：视图据此做滚动锚定，追尾晚归据此丢弃过期结果 */
    rev: number
    lastOp: 'open' | 'head' | 'tail' | 'up' | 'append'
    /** lastOp 为 up 时插入到原首行之前的行数 */
    added: number
  } | null
  /** 保存前检测到远端变更时的三态确认 */
  editorConflict: EditorConflict | null
  /** 最近一次打开文件在渲染层看到的耗时（含主进程读取与 IPC） */
  editorReadMs: number
  /** 标题栏关闭按钮 -> 编辑器内部的关闭确认；0 为初始值 */
  editorCloseRequest: number
  /** 编辑器标签数达到上限且全脏时的确认请求 */
  editorTabsLimitRequest: { pending: EditorTabMeta; token: number } | null
  /** 确认淘汰最旧脏标签并打开新文件 */
  confirmEditorTabsLimit: (expected: { pending: EditorTabMeta; token: number }) => void
  /** 取消打开新文件 */
  cancelEditorTabsLimit: () => void
  /** 有未保存修改时又点了另一个文件：先挂起，等用户保存/放弃后再加载 */
  pendingEditorOpen: { sessionId: string; path: string } | null
  /**
   * 正在打开的文件。入口行靠它做 0ms 转圈；slow 超过 OPEN_EDITOR_SLOW_MS
   * 才置位，主工作区据此显示占位，小文件不会闪屏。
   */
  openingEditor: { sessionId: string; path: string; slow: boolean } | null
  /** 取消本次打开：递增 seq，让迟到的 beginReadText 走 cancelReadText 清理 */
  cancelOpeningEditor: () => void

  /**
   * 每个会话的文件通道后端。
   *
   * 'shell' 表示远端没有 sftp-server，主进程已经退回「用普通命令跑 ls/cat/cp」
   * 的通道。这里只镜像主进程的判断结果，用于在面板头部挂一个安静的角标 ——
   * 渲染层绝不自作主张改模式，否则两边会各说各话。
   */
  modeBySession: Record<string, SftpBackendMode>
  /** 主进程广播的模式变更（也用于首帧对齐时写入结果） */
  setMode: (sessionId: string, mode: SftpBackendMode) => void
  /** 会话关闭时清掉：id 会被重连复用，留着会让新会话一上线就顶着旧角标 */
  clearMode: (sessionId: string) => void
  /**
   * 主动问一次主进程「这个会话现在走哪条通道」。
   *
   * 事件只推未来发生的变化：降级若发生在用户点开面板之前，光靠订阅会让
   * 角标缺一帧（甚至一直不出现）。所以打开/切换会话时补一次拉取。
   */
  syncMode: (sessionId: string) => Promise<void>

  /** 文件树刷新版本号（bump 后所有已挂载的树层级重新加载自身目录） */
  treeVersion: number
  bumpTree: () => void
  /** 终端右键「在文件面板定位」的一次性请求 */
  revealRequest: { sessionId: string; path: string; token: number } | null
  revealInFiles: (sessionId: string, path: string) => void
  clearRevealRequest: () => void

  openFor: (sessionId: string, title: string) => Promise<void>
  close: () => void

  /*
   * 三个单调序号：每次开面板 / 导航 / 打开编辑器都 +1，回来后只认「还是自己那一号」。
   * 光比对 sessionId + 目录名不够 —— A→B→A(force) 这种来回切，
   * 最早的 A 请求回来时 sessionId 和 remoteDir 都对得上，照样把新列表覆盖成旧的。
   */
  openForSeq: number
  navLocalSeq: number
  navRemoteSeq: number
  openEditorSeq: number

  navLocal: (dir: string) => Promise<void>
  /**
   * 切到某个远端目录。
   * @param options.force true = 忽略 30 秒新鲜缓存，强制重拉（刷新按钮用）
   */
  navRemote: (dir: string, options?: { force?: boolean }) => Promise<void>
  refreshLocal: () => Promise<void>
  refreshRemote: () => Promise<void>
  setLocalSel: (paths: string[]) => void
  setRemoteSel: (paths: string[]) => void

  /**
   * 上传一批本地路径到远端目录。
   * @param keepRoot 目录项是否在远端保留本地目录名（「上传文件夹」= true；
   *                 拖拽沿用历史语义 false，把目录内容铺进目标目录）
   */
  uploadPaths: (
    sessionId: string | null,
    localPaths: string[],
    remoteDir?: string,
    keepRoot?: boolean
  ) => Promise<void>
  /**
   * 弹系统对话框上传文件（可多选），落到 resolved 目标目录。
   *
   * 这一步以前在每个面板里各写一遍（解析目录 → 记住 → 弹框 → toast → 刷新），
   * 5 个面板就是 5 份几乎相同的 20 行。现在执行链路只留在这里，
   * 面板只负责「按钮点了调用它」和「成功后重绘自己」。
   *
   * @param sessionId 目标会话（会话内文件树必须传自己的；不能依赖 store.sessionId）
   * @returns 实际入队的任务数；用户取消或没有可用目录时返回 null
   */
  uploadFileDialog: (
    sessionId: string | null,
    remoteDir?: string,
    force?: boolean
  ) => Promise<UploadResult | null>
  /** 弹系统目录对话框上传文件夹（可多选，远端保留同名目录） */
  uploadFolder: (
    sessionId: string | null,
    remoteDir?: string,
    force?: boolean
  ) => Promise<UploadResult | null>
  /**
   * 请求上传：先解析默认目标目录并挂起一个待确认请求，
   * 由 FileManagerPanel 渲染目标目录选择框，用户确认后才真正开始传输。
   */
  requestUpload: (
    sessionId: string | null,
    localPaths: string[],
    preferredDir?: string
  ) => Promise<void>
  /** 待确认的上传请求（null = 没有） */
  uploadRequest: { localPaths: string[]; defaultDir: string } | null
  /** 关闭待确认请求（用户取消） */
  cancelUploadRequest: () => void
  /**
   * 下载一批远端路径到指定的本地目录（不弹对话框）。
   * @returns 入队数；没有可用目录/空选择时返回 null
   */
  downloadPaths: (
    sessionId: string | null,
    remotePaths: string[],
    localDir?: string,
    options?: { resume?: boolean; resumeLocalPath?: string }
  ) => Promise<UploadResult | null>
  /**
   * 下载：给了本地目录就直接入队，没给就弹系统对话框选保存位置。
   * 目录的递归遍历在主进程（sftpManager），渲染层不需要预先展开。
   */
  downloadTo: (
    sessionId: string | null,
    remotePaths: string[],
    localDir?: string
  ) => Promise<UploadResult | null>
  /** 一键下载到本机「下载」文件夹（不弹对话框） */
  downloadToDefault: (
    sessionId: string | null,
    remotePaths: string[]
  ) => Promise<UploadResult | null>
  applyProgress: (e: TransferProgressEvent) => void
  /** 暂停 / 继续 / 终止单个传输任务（主进程负责真正停住分块循环） */
  pauseTask: (id: string) => Promise<void>
  resumeTask: (id: string) => Promise<void>
  cancelTask: (id: string) => Promise<void>
  clearFinished: () => void

  openEditor: (sessionId: string | null, path: string, force?: boolean | { evictOldest: true }) => Promise<void>
  closeEditor: () => void
  removeEditorTab: (sessionId: string, path: string) => void
  reloadEditor: () => void
  /** 新增：更新编辑器草稿与脏状态（供编辑器实时同步未保存修改） */
  updateEditorDraft: (key: string, content: string, dirty: boolean) => void
  /** 新增：激活指定编辑器标签（切回文件标签页） */
  activateEditorTab: (key: string) => void
  /** 新增：请求关闭编辑器标签（脏则先弹确认）；不传 key 表示当前激活的编辑器 */
  requestCloseEditorTab: (key?: string) => void
  /** 新增：直接关闭编辑器标签（确认后调用） */
  closeEditorTab: (key: string) => void
  openLargeLog: (sessionId: string, path: string, seq?: number) => Promise<void>
  loadLargeLog: (mode: 'up' | 'head' | 'tail') => Promise<void>
  appendLargeLogTail: () => Promise<void>
  setLargeLogFollowing: (following: boolean) => void
  closeLargeLog: () => void
  /** 新增：激活指定大日志标签 */
  activateLogTab: (key: string) => void
  /** 新增：关闭大日志标签 */
  closeLogTab: (key: string) => void
  /** 新增：清除当前激活的文件标签（切回终端），不关闭已打开的标签 */
  clearActiveWorkspaceFileTab: () => void
  /** 保存当前激活的编辑器（editing）；content 由编辑器在保存时一次性序列化 */
  saveEditor: (
    content: string,
    opts?: { close?: boolean; open?: EditorTabMeta; overwrite?: EditorConflict }
  ) => Promise<boolean>
  /** 批量保存所有脏标签（关窗确认时用），全部保存成功且无残留脏状态才返回 true */
  saveAllEditors: () => Promise<boolean>
  resolveEditorConflict: (mode: 'reload' | 'cancel', expected: EditorConflict) => Promise<void>
  /** 兼容：同步当前激活编辑器的 dirty（editorsByKey 与 editorDirty 镜像一起更新） */
  setEditorDirty: (dirty: boolean) => void
  /** 编辑器每发生一次用户输入就 +1，用来区分「读取/保存开始后是否又改过」 */
  editorEditSeq: number
  noteEditorEdit: () => void
  /** 流式读取收尾时把 store 的 loading 归位，失败时标记 loadError 禁止覆盖保存 */
  finishEditorStream: (streamId: string, failed?: boolean) => void
  /** 流式后续分块发现解码错误时置位对应标签的 decodeErrors 标记 */
  markEditorDecodeErrors: (streamId: string) => void
  /** 兼容：委托 requestCloseEditorTab() 关闭当前激活的编辑器 */
  requestCloseEditor: () => void
  confirmPendingEditorOpen: (expected: EditorTabMeta) => Promise<void>
  cancelPendingEditorOpen: () => void
  /** 只收起文件管理面板，不触碰编辑器标签 */
  hidePanel: () => void

  removeRemote: (path: string) => Promise<void>
  removeLocal: (path: string) => Promise<void>
  mkdirRemote: (name: string) => Promise<void>
  mkdirLocal: (name: string) => Promise<void>
  renameRemote: (path: string, newName: string) => Promise<void>
  renameLocal: (path: string, newName: string) => Promise<void>
  chmodRemote: (path: string, mode: number) => Promise<void>
  /**
   * 正在执行删除 / 重命名 / 改权限的键（`busyPathKey(sessionId, path)`）。
   * 三个入口（侧栏树、会话树、双栏右栏）共用这一份，避免同一行在不同面板里
   * 一个转圈一个还能重复点。
   */
  busyPaths: string[]
  /** 置位 / 释放行级忙碌态；调用方必须放在 try/finally 里 */
  setPathBusy: (sessionId: string, path: string, busy: boolean) => void
}
