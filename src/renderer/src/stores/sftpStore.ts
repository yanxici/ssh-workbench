import { create } from 'zustand'
import type {
  LocalFile,
  RemoteFile,
  RemoteTextReadMode,
  SftpBackendMode,
  TextEncoding,
  TransferProgressEvent,
  TransferTask
} from '@shared/types'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { localDirname, localJoin, remoteDirname, remoteJoin } from '@/lib/utils'
import { normalizeRemoteDir, rememberUploadDir, resolveUploadDir } from '@/lib/uploadDir'
import { invalidateDir, loadDir, peekDir } from '@/lib/dirCache'
import { useToastStore } from './toastStore'
import { useFirmwareStore } from './firmwareStore'
import { queueTransferNotify } from '@/lib/taskNotify'
import { onSessionClosed } from '@/lib/sessionLifecycle'

/**
 * 已经发过完成通知的 taskId。
 *
 * 为什么需要：主进程的进度事件有节流队列，同一个 taskId 的终态（done/error）
 * 可能重复到达（applyProgress 里专门为"晚到的旧事件"做了单调保护）。
 * 每多弹一条「传输完成」，用户对这条提示的信任就掉一截。
 *
 * 不清空是有意的：taskId 是每次传输新生成的 uuid，集合增长的速度等于
 * 一次会话里的传输次数（几十到几百），比任何清空时机都便宜。
 */
const notifiedTasks = new Set<string>()

/*
 * 传输完成后的刷新聚合窗口。
 *
 * 300ms 是「一批传完就别再刷」与「单个文件传完要马上看见」的折中：
 * 单文件场景延迟 300ms 无感，批量场景能把 N 次变成 1 次。
 * 用尾沿（每次 done 都重置定时器）而不是首沿，否则大文件陆续完成时会
 * 每 300ms 刷一次，等于没聚合。
 */
const DONE_REFRESH_MS = 300
let doneRefreshTimer: ReturnType<typeof setTimeout> | null = null

function scheduleDoneRefresh(get: () => SftpState): void {
  if (doneRefreshTimer !== null) clearTimeout(doneRefreshTimer)
  doneRefreshTimer = setTimeout(() => {
    doneRefreshTimer = null
    get().bumpTree()
    void get().refreshRemote()
    void get().refreshLocal()
  }, DONE_REFRESH_MS)
}
const pendingEditorWrites = new Map<string, Promise<unknown>>()

/**
 * 「打开中」占位的慢速阈值（ms）。
 *
 * 180ms 内的读盘属于正常往返，此时闪一下遮罩反而是噪声；超过它才说明链路慢，
 * 用户需要看到明确的进行中信号和取消入口。
 */
export const OPEN_EDITOR_SLOW_MS = 180
export const MAX_EDITOR_TABS = 5
const LARGE_LOG_LIMIT = 32 * 1024 * 1024
const LARGE_LOG_WINDOW = 1024 * 1024
const LARGE_LOG_BUFFER_MAX = 8 * 1024 * 1024
let largeLogTailBusy = false
let largeLogRev = 0

/*
 * 向前拼接：窗口边界可能切在行中间，新块的最后一段与旧首行属于同一行。
 * 只拷贝行指针数组，不再拼出并 slice 数 MB 的连续字符串。
 */
function prependLines(head: string[], tail: string[]): string[] {
  if (tail.length === 0) return head
  const out = head.slice(0, -1)
  out.push((head[head.length - 1] ?? '') + tail[0])
  for (let k = 1; k < tail.length; k += 1) out.push(tail[k])
  return out
}

export interface EditorTabMeta {
  sessionId: string
  path: string
}

export interface EditorConflict extends EditorTabMeta {
  rev: number
  editSeq: number
  close: boolean
  open?: EditorTabMeta
}

function upsertEditorTab(list: EditorTabMeta[], tab: EditorTabMeta): EditorTabMeta[] {
  const without = list.filter((x) => !(x.sessionId === tab.sessionId && x.path === tab.path))
  return [...without, tab].slice(-MAX_EDITOR_TABS)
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

/**
 * 行级忙碌键：`sessionId + path`。
 *
 * 多台主机可能同时打开同名路径（/var/log/old），只存 path 会让 A 机的删除
 * 把 B 机同名行也锁住。文件操作永远属于某个具体会话，键也必须带上会话。
 */
export function busyPathKey(sessionId: string, path: string): string {
  return `${sessionId}:${path}`
}

/** 一次「选本地 → 上传」的结果：入队数 + 实际落点 */
export interface UploadResult {
  count: number
  /** 远端目标目录 */
  target: string
}

/**
 * 上传执行链路的唯一实现：解析目标目录 → 记住 → 弹系统对话框 → 入队 → 失效缓存 → 提示。
 *
 * 抽出来之前，文件侧栏、会话文件树、双栏远程栏各自写了一遍（每份 19–26 行），
 * 改一处行为（比如目录解析兜底）就得同步改 4 个地方，漏一个就是「有的入口好使、有的不好使」。
 *
 * 用参数注入 get 而不是直接 useSftpStore.getState()：避免本模块在
 * 自身初始化期间引用自己的导出（circular），也让这个函数可以被单测直接驱动。
 */
async function pickAndUpload(
  get: () => { remoteDir: string },
  /**
   * 目标会话**必须由调用方传入**：这套执行链路同时服务双栏面板（会话挂在 store 上）
   * 和会话内文件树（每个会话树有自己的 sessionId）。以前这里读 get().sessionId，
   * 而 store.sessionId 只在 openFor 里赋值、全应用没有调用者 —— 于是文件树里的
   * 上传/下载全部静默 return null（点了没反应、也不报错）。
   */
  sessionId: string | null,
  remoteDir: string | undefined,
  kind: 'file' | 'folder',
  /**
   * 目录上传默认会跳过「大小与修改时间都一致」的文件（见 sftpManager.isUpToDate）。
   * 用户怀疑跳过判断出错时，用这个开关强制全量重传。
   */
  force = false
): Promise<UploadResult | null> {
  if (!sessionId) return null

  // 目标目录：显式指定 → 当前目录 → 上次用过 → 远端 home
  const target =
    normalizeRemoteDir(remoteDir ?? get().remoteDir) || (await resolveUploadDir(sessionId))
  if (!target) {
    useToastStore.getState().push({
      kind: 'warning',
      title: tNow('files.ui.toast.noTargetDir'),
      detail:
        kind === 'folder'
          ? tNow('files.ui.toast.enterDirUploadFolder')
          : tNow('files.ui.toast.enterDirUploadFile')
    })
    return null
  }
  rememberUploadDir(sessionId, target)

  const label =
    kind === 'folder'
      ? tNow('files.ui.toast.uploadKindFolder')
      : tNow('files.ui.toast.uploadKindFile')
  const res =
    kind === 'folder'
      ? await call(window.api.sftp.uploadFolderDialog(sessionId, target, true, force), {
          errorTitle: tNow('files.ui.toast.uploadFailedWithKind', { kind: label })
        })
      : await call(window.api.sftp.uploadDialog(sessionId, target, force), {
          errorTitle: tNow('files.ui.toast.uploadFailedWithKind', { kind: label })
        })
  if (!res || res.canceled) return null

  // 目标目录内容会变：先失效缓存，各面板按需重绘（它们自己决定刷新哪个树）
  invalidateDir(sessionId, target)
  useToastStore.getState().push({
    kind: 'info',
    title:
      kind === 'folder'
        ? tNow('files.ui.toast.queuedFolderUploads', { count: res.count })
        : tNow('files.ui.toast.queuedUploads', { count: res.count }),
    detail:
      kind === 'folder'
        ? tNow('files.ui.toast.targetFolderDetail', { target })
        : tNow('files.ui.toast.targetDetail', { target })
  })
  return { count: res.count, target }
}

interface SftpState {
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
  /**
   * 远程编辑器：sessionId 跟着一起存，保存时不必再让面板补上下文。
   *
   * 大文件只有首个 256KB 存在 `content`，后续块由编辑器直接追加进 CodeMirror；
   * store 不持有完整文本，避免 20MB 字符串在 React 和编辑器里各留一份。
   */
  editing: {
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
  } | null
  /** 已打开的文件标签（最多 5 个；真正的内容仍由当前活动编辑器持有） */
  editorTabs: EditorTabMeta[]
  /** 超过 32MB 的只读大日志窗口 */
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
  /** 编辑器文件标签是否在前台；切回终端时编辑器保持挂载，未保存内容不丢 */
  editorTabActive: boolean
  /** 编辑器脏状态镜像，供标题栏文件标签显示圆点 */
  editorDirty: boolean
  /** 保存前检测到远端变更时的三态确认 */
  editorConflict: EditorConflict | null
  /** 最近一次打开文件在渲染层看到的耗时（含主进程读取与 IPC） */
  editorReadMs: number
  /** 标题栏关闭按钮 -> 编辑器内部的关闭确认；0 为初始值 */
  editorCloseRequest: number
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
    localDir?: string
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

  openEditor: (sessionId: string | null, path: string, force?: boolean) => Promise<void>
  closeEditor: () => void
  removeEditorTab: (sessionId: string, path: string) => void
  reloadEditor: () => void
  openLargeLog: (sessionId: string, path: string, seq?: number) => Promise<void>
  loadLargeLog: (mode: 'up' | 'head' | 'tail') => Promise<void>
  appendLargeLogTail: () => Promise<void>
  setLargeLogFollowing: (following: boolean) => void
  closeLargeLog: () => void
  saveEditor: (
    content: string,
    opts?: { close?: boolean; open?: EditorTabMeta; overwrite?: EditorConflict }
  ) => Promise<boolean>
  resolveEditorConflict: (mode: 'reload' | 'cancel', expected: EditorConflict) => Promise<void>
  setEditorTabActive: (active: boolean) => void
  setEditorDirty: (dirty: boolean) => void
  /** 编辑器每发生一次用户输入就 +1，用来区分「读取/保存开始后是否又改过」 */
  editorEditSeq: number
  noteEditorEdit: () => void
  /** 流式读取收尾时把 store 的 loading 归位，否则 saveEditor 一直以为还在加载 */
  finishEditorStream: (streamId: string) => void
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

export const useSftpStore = create<SftpState>()((set, get) => ({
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

  modeBySession: {},

  setMode: (sessionId, mode) =>
    set((s) =>
      s.modeBySession[sessionId] === mode
        ? s
        : { modeBySession: { ...s.modeBySession, [sessionId]: mode } }
    ),

  clearMode: (sessionId) =>
    set((s) => {
      if (s.modeBySession[sessionId] === undefined) return s
      const next = { ...s.modeBySession }
      delete next[sessionId]
      return { modeBySession: next }
    }),

  syncMode: async (sessionId) => {
    // silent：这条只是补首帧的对齐，失败时不该在用户眼前弹错误
    const mode = await call(window.api.sftp.mode(sessionId), { silent: true })
    if (mode) get().setMode(sessionId, mode)
  },

  bumpTree: () => set((s) => ({ treeVersion: s.treeVersion + 1 })),
  revealInFiles: (sessionId, path) =>
    set({ revealRequest: { sessionId, path, token: Date.now() } }),
  clearRevealRequest: () => set({ revealRequest: null }),

  /* ---------------- 开关 ---------------- */

  openFor: async (sessionId, title) => {
    const prev = get().sessionId
    const seq = get().openForSeq + 1
    if (prev !== sessionId) {
      /*
       * 切会话只清自己这一屏，不再 clearDirCache() 全清。
       *
       * 全清是对「串味」最粗暴的解法，代价是别的会话（包括后台正在展开的树）
       * 刚读到的目录全部作废，来回切两下就在狂发 list 请求。
       * 旧会话的缓存按 sessionId 隔离，本来就串不了，真正要防的是本界面
       * 还挂着上一台的 remoteDir / remoteFiles。
       */
      if (prev) invalidateDir(prev)
      set({
        openForSeq: seq,
        open: true,
        sessionId,
        sessionTitle: title,
        localSel: [],
        remoteSel: [],
        remoteDir: '',
        remoteFiles: [],
        remoteLoading: true
      })
    } else {
      set({ openForSeq: seq, open: true, sessionId, sessionTitle: title, localSel: [], remoteSel: [] })
    }

    if (!get().localDir) {
      const home = await call(window.api.local.home(), { silent: true })
      if (home) await get().navLocal(home)
    } else {
      await get().refreshLocal()
    }

    const remoteHome = await call(window.api.sftp.home(sessionId), {
      errorTitle: tNow('files.ui.err.openManager')
    })
    /*
     * 两次 await 期间用户完全可能又切到另一个会话（或关掉面板）。
     * 不校验的话，慢的那个会话会把自己的 home 目录写进已经切走的界面：
     * 标签写着 B，列表却是 A 的家目录，点上传直接传到错的机器上。
     */
    if (get().openForSeq !== seq || get().sessionId !== sessionId || !get().open) return
    // home 拿不到（会话掉线/后端不支持）时必须自己收尾 loading，否则界面永远
    // 转圈：navRemote 不会被调用，remoteLoading 没人复位。
    if (remoteHome) await get().navRemote(remoteHome)
    else set({ remoteLoading: false })
  },

  close: () => set({ open: false }),
  hidePanel: () => set({ open: false }),

  /* ---------------- 导航与刷新 ---------------- */

  navLocal: async (dir) => {
    /*
     * 和 navRemote 一样按序号只认最后一次导航：本地目录列表也可能慢返回，
     * 用户先点 A 再点 B 时，A 的迟到结果会把面板拽回 A（与刚点的 B 相反）。
     */
    const seq = get().navLocalSeq + 1
    set({ navLocalSeq: seq, localLoading: true })
    const files = await call(window.api.local.list(dir), {
      errorTitle: tNow('files.ui.err.readLocal')
    })
    if (get().navLocalSeq !== seq) return
    if (files) set({ localDir: dir, localFiles: files, localSel: [] })
    set({ localLoading: false })
  },

  navRemote: async (dir, options) => {
    const sessionId = get().sessionId
    if (!sessionId) return
    const seq = get().navRemoteSeq + 1
    set({ navRemoteSeq: seq })
    // force：绕过 30 秒新鲜期，用户点了刷新就必须真发一次请求
    const force = options?.force === true

    /*
     * 先看缓存：有就直接上屏，不让界面空着等往返。
     * 过期缓存也先用（stale-while-revalidate），随后后台补新数据。
     * force 时不走「新鲜就直接返回」那条捷径，但仍先把旧内容留在屏上。
     */
    const { cached, fresh } = peekDir(sessionId, dir)
    if (cached) {
      set({ remoteDir: dir, remoteFiles: cached.files, remoteSel: [], remoteLoading: !fresh || force })
      if (fresh && !force) return
    } else {
      /*
       * 缓存未命中时必须先把 remoteDir 落到目标目录：下面两处「只认当前目录
       * 的结果」都靠它判断，不写就等于自己把自己的回包丢掉 ——
       * 界面会永远转圈，且要再点一次（那时缓存已写好）才出内容。
       */
      set({ remoteDir: dir, remoteFiles: [], remoteSel: [], remoteLoading: true })
    }

    const files = await loadDir(
      sessionId,
      dir,
      () => call(window.api.sftp.list(sessionId, dir), { errorTitle: tNow('files.ui.err.readRemote') }),
      force
    )
    /*
     * 后台刷新返回时用户可能已经切到别的目录，只认当前目录的结果。
     * 旧实现的条件是 (remoteDir === dir || !cached)：从有缓存的 A 跳到
     * 从没进过的 B 时，A 的迟到响应会把界面拽回 A —— 与「用户刚点的 B」相反。
     * 现在只在「还是同一个目录」时接受结果；!cached 那条只对首屏兜底。
     */
    if (
      files &&
      get().navRemoteSeq === seq &&
      get().sessionId === sessionId &&
      get().remoteDir === dir
    ) {
      set({ remoteFiles: files, remoteSel: get().remoteSel })
    }
    // 慢响应回来时用户可能已经切走：只认本会话的当前目录，否则会把别的会话
    // 的 loading 提前摘掉（或摘不掉）。
    if (
      get().navRemoteSeq === seq &&
      get().sessionId === sessionId &&
      get().remoteDir === dir
    ) {
      set({ remoteLoading: false })
    }
  },

  refreshLocal: async () => {
    const { localDir } = get()
    if (localDir) await get().navLocal(localDir)
  },

  /**
   * 刷新当前远端目录。
   *
   * 必须带 force：navRemote 命中 30 秒内的缓存会直接 return，
   * 于是「点刷新按钮没反应」—— 用户唯一能确认列表是最新的手段失效了。
   */
  refreshRemote: async () => {
    const { remoteDir } = get()
    if (remoteDir) await get().navRemote(remoteDir, { force: true })
  },

  setLocalSel: (paths) => set({ localSel: paths }),
  setRemoteSel: (paths) => set({ remoteSel: paths }),

  /* ---------------- 传输 ---------------- */

  uploadPaths: async (sessionId, localPaths, remoteDir, keepRoot) => {
    if (!sessionId || localPaths.length === 0) return

    // 目标目录按「显式指定 → 当前目录 → 上次目录 → 远端 home」解析；
    // 全都拿不到时不再静默 return（以前就是这样，用户点了没反应），
    // 而是弹出一个空白的目录选择框让用户自己填。
    const target = normalizeRemoteDir(remoteDir ?? get().remoteDir) || (await resolveUploadDir(sessionId))
    if (!target) {
      set({ uploadRequest: { localPaths, defaultDir: '' } })
      return
    }

    rememberUploadDir(sessionId, target)
    const ids = await call(
      window.api.sftp.upload(sessionId, localPaths, target, keepRoot ? { keepRoot: true } : undefined),
      { errorTitle: tNow('files.ui.err.upload') }
    )
    if (ids) {
      // 上传会改变目标目录内容：失效该目录并在完成后刷新，避免看到旧列表
      invalidateDir(sessionId, target)
      useToastStore.getState().push({
        kind: 'info',
        title: tNow('files.ui.toast.queuedUploads', { count: ids.length }),
        detail: tNow('files.ui.toast.targetDetail', { target })
      })
    }
  },

  uploadFileDialog: async (sessionId, remoteDir, force) =>
    pickAndUpload(get, sessionId, remoteDir, 'file', force),
  uploadFolder: async (sessionId, remoteDir, force) =>
    pickAndUpload(get, sessionId, remoteDir, 'folder', force),

  requestUpload: async (sessionId, localPaths, preferredDir) => {
    if (!sessionId || localPaths.length === 0) return
    const { remoteDir } = get()
    const defaultDir = await resolveUploadDir(sessionId, preferredDir ?? remoteDir)
    set({ uploadRequest: { localPaths, defaultDir } })
  },

  cancelUploadRequest: () => set({ uploadRequest: null }),

  downloadPaths: async (sessionId, remotePaths, localDir) => {
    const target = localDir ?? get().localDir
    if (!sessionId || remotePaths.length === 0 || !target) return null
    const ids = await call(window.api.sftp.download(sessionId, remotePaths, target), {
      errorTitle: tNow('files.ui.err.download')
    })
    if (!ids) return null
    useToastStore.getState().push({
      kind: 'info',
      title: tNow('files.ui.toast.queuedDownloads', { count: ids.length }),
      detail: tNow('files.ui.toast.targetDetail', { target })
    })
    return { count: ids.length, target }
  },

  downloadTo: async (sessionId, remotePaths, localDir) => {
    if (!sessionId || remotePaths.length === 0) return null
    // 给了目录就走上面那条（本地栏拖拽、右键「下载到左侧目录」）；
    // 没给就弹系统对话框，落点由用户临时决定
    if (localDir) return get().downloadPaths(sessionId, remotePaths, localDir)
    const res = await call(window.api.sftp.downloadDialog(sessionId, remotePaths), {
      errorTitle: tNow('files.ui.err.download')
    })
    if (!res || res.canceled) return null
    useToastStore.getState().push({
      kind: 'info',
      title: tNow('files.ui.toast.queuedDownloads', { count: res.count })
    })
    return { count: res.count, target: '' }
  },

  downloadToDefault: async (sessionId, remotePaths) => {
    if (!sessionId || remotePaths.length === 0) return null
    const dir = await call(window.api.sftp.downloadsDir(), { silent: true })
    return dir ? get().downloadPaths(sessionId, remotePaths, dir) : null
  },

  applyProgress: (e) => {
    /*
     * set() 的 updater 是个纯函数，里面的局部量出门就没了；而下面的通知判定
     * 需要用到「这一帧算出来的终态」。所以用一个外置槽位把它带出来 ——
     * 比在 set 之后再 findIndex 查一遍更稳（并发多个 taskId 时查回来的可能是别人）。
     */
    const slot: { done: TransferTask | null } = { done: null }

    set((s) => {
      const idx = s.transfers.findIndex((t) => t.id === e.taskId)
      const base: TransferTask =
        idx >= 0
          ? s.transfers[idx]
          : {
              id: e.taskId,
              sessionId: e.sessionId,
              direction: e.direction,
              localPath: e.localPath,
              remotePath: e.remotePath,
              transferred: 0,
              total: 0,
              status: 'pending',
              startedAt: Date.now()
            }

      const finished = e.status === 'done' || e.status === 'error' || e.status === 'canceled'
      const updated: TransferTask = {
        ...base,
        // 传输是单调递增的：晚到的旧事件（节流队列）不能把进度条往回拉
        transferred:
          e.status === 'pending'
            ? base.transferred
            : Math.max(base.transferred, Math.max(0, e.transferred || 0)),
        total: e.total > 0 ? e.total : base.total,
        unit: e.unit ?? base.unit,
        status: e.status,
        error: e.error,
        note: e.note ?? base.note,
        speedBps: e.speedBps,
        finishedAt: finished ? Date.now() : base.finishedAt
      }

      if (finished) slot.done = updated
      const next = [...s.transfers]
      if (idx >= 0) next[idx] = updated
      else next.push(updated)
      // 新任务出现时，即使上次手动关掉了浮层也要重新展示进度
      return { transfers: next, dockClosed: idx >= 0 ? s.dockClosed : false }
    })

    /*
     * 传输完成后刷新对应侧的列表，让新文件马上可见。
     * 除了目录列表还要 bumpTree：侧栏的文件树是另一份数据，
     * 只刷目录列表的话，左侧树里看不到刚传上去的文件。
     */
    /*
     * 完成事件做尾部聚合。
     *
     * 一次批量传 200 个文件会来 200 条 done：逐条 bumpTree 就是 200 次
     * treeVersion 递增（每次让侧栏文件树整棵重渲染），逐条 refreshRemote
     * 就是 200 次 force 目录拉取（绕过 30 秒缓存，全是真 IPC + 远端 readdir）。
     * 合到 300ms 的尾沿后，一批传完只刷新一次。
     *
     * 两侧都要刷：一批里可能既有上传又有下载，按最后一条的 direction 只刷一侧
     * 会让另一侧停在旧列表上。
     */
    if (e.status === 'done') scheduleDoneRefresh(get)

    /*
     * 固件上传完成 → 记下远端路径，供后续校验/升级使用。
     *
     * 以前这段逻辑挂在固件面板的组件 useEffect 里：面板一关（含按 Esc）上传
     * 完成态就永远收不到；面板开着时又只比 status，不比对 taskId，第二轮上传
     * 开始后旧记录会把旧固件路径复活。放在这里由 taskId 精确对齐，两个问题一起没。
     */
    const done = slot.done
    if (done && done.status === 'done' && done.direction === 'upload' && done.remotePath) {
      const firmware = useFirmwareStore.getState()
      if (firmware.uploadTaskId === done.id && firmware.uploadedPath !== done.remotePath) {
        firmware.markUploaded(done.remotePath)
      }
    }

    /*
     * 完成/失败的通知。
     *
     * 必须去重：主进程的进度事件有节流队列，同一个 taskId 的 done 可能重复到达
     * （见上面"晚到的旧事件不能把进度条往回拉"那条注释）。这里用一份
     * 已通知过的 taskId 集合挡住重复 —— 每多弹一条"传输完成"，用户对这条
     * 提示的信任就掉一截。
     */
    if (done && !notifiedTasks.has(e.taskId)) {
      notifiedTasks.add(e.taskId)
      const name = done.remotePath || done.localPath || tNow('files.ui.toast.fileFallback')
      const base = name.split(/[\\/]/).pop() || name
      queueTransferNotify({
        sessionId: e.sessionId,
        ok: done.status === 'done',
        bytes: done.total > 0 ? done.total : done.transferred,
        name: base
      })
    }
  },

  setDockCollapsed: (collapsed) => set({ dockCollapsed: collapsed }),

  pauseTask: async (id) => {
    // 先本地置 paused：主进程的下一个分块边界才真正停住，界面不该等着
    set((s) => ({
      transfers: s.transfers.map((t) =>
        t.id === id && (t.status === 'running' || t.status === 'pending')
          ? { ...t, status: 'paused' as const, speedBps: 0 }
          : t
      )
    }))
    await window.api.sftp.pauseTransfer(id)
  },

  resumeTask: async (id) => {
    set((s) => ({
      transfers: s.transfers.map((t) =>
        t.id === id && t.status === 'paused' ? { ...t, status: 'running' as const } : t
      )
    }))
    await window.api.sftp.resumeTransfer(id)
  },

  cancelTask: async (id) => {
    set((s) => ({
      transfers: s.transfers.map((t) =>
        t.id === id && (t.status === 'running' || t.status === 'pending' || t.status === 'paused')
          ? { ...t, status: 'canceled' as const, speedBps: 0, finishedAt: Date.now() }
          : t
      )
    }))
    await window.api.sftp.cancelTransfer(id)
  },

  showDock: () => set({ dockClosed: false, dockCollapsed: false }),

  closeDock: () =>
    set((s) => ({
      dockClosed: true,
      transfers: s.transfers.filter(
        (t) => t.status === 'pending' || t.status === 'running' || t.status === 'paused'
      )
    })),

  dismissTask: (id) =>
    set((s) => ({ transfers: s.transfers.filter((t) => t.id !== id) })),

  clearFinished: () =>
    set((s) => ({
      transfers: s.transfers.filter(
        (t) => t.status === 'pending' || t.status === 'running' || t.status === 'paused'
      )
    })),

  /* ---------------- 远程编辑器 ---------------- */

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
  },

  openLargeLog: async (sessionId, path, seq) => {
    const st = await call(window.api.sftp.stat(sessionId, path), {
      errorTitle: tNow('files.ui.largeLog.openFailed')
    })
    if (!st) return
    // 被更晚的一次打开接管：丢弃本次，避免大文件晚归覆盖刚打开的小文件编辑器
    if (seq !== undefined && get().openEditorSeq !== seq) return
    const offset = Math.max(0, st.size - LARGE_LOG_WINDOW)
    const range = await call(
      window.api.sftp.readRange(sessionId, path, offset, LARGE_LOG_WINDOW),
      { errorTitle: tNow('files.ui.largeLog.openFailed') }
    )
    if (!range) return
    if (seq !== undefined && get().openEditorSeq !== seq) return
    set({
      largeLog: {
        sessionId,
        path,
        lines: range.content.split('\n'),
        chars: range.content.length,
        encoding: range.encoding,
        offset: range.offset,
        end: range.size,
        size: range.size,
        mtime: range.mtime,
        loading: false,
        following: false,
        rev: ++largeLogRev,
        lastOp: 'open',
        added: 0
      },
      open: false
    })
  },

  loadLargeLog: async (mode) => {
    const current = get().largeLog
    if (!current || current.loading) return
    const offset =
      mode === 'head'
        ? 0
        : mode === 'tail'
          ? Math.max(0, current.size - LARGE_LOG_WINDOW)
          : Math.max(0, current.offset - LARGE_LOG_WINDOW)
    if (mode === 'up' && current.offset === 0) return
    const length =
      mode === 'up'
        ? Math.min(LARGE_LOG_WINDOW, current.offset)
        : LARGE_LOG_WINDOW
    set({ largeLog: { ...current, loading: true } })
    const range = await call(
      window.api.sftp.readRange(current.sessionId, current.path, offset, length),
      { errorTitle: tNow('files.ui.largeLog.loadFailed') }
    )
    if (!range) {
      set((s) =>
        s.largeLog && s.largeLog.path === current.path && s.largeLog.sessionId === current.sessionId
          ? { largeLog: { ...s.largeLog, loading: false } }
          : s
      )
      return
    }
    set((s) => {
      const cur = s.largeLog
      if (!cur || cur.sessionId !== current.sessionId || cur.path !== current.path) return s
      const incoming = range.content.split('\n')
      if (mode === 'up') {
        const merged = prependLines(incoming, cur.lines)
        let chars = range.content.length + cur.chars
        let end = cur.end
        let n = merged.length
        // 超上限从尾部丢行：读者正在往上翻，尾部离视口最远
        while (chars > LARGE_LOG_BUFFER_MAX && n > 1) {
          n -= 1
          chars -= merged[n].length + 1
          end = -1
        }
        if (n < merged.length) merged.length = n
        return {
          largeLog: {
            ...cur,
            lines: merged,
            chars,
            end,
            offset: range.offset,
            size: range.size,
            mtime: range.mtime,
            loading: false,
            rev: ++largeLogRev,
            lastOp: 'up',
            added: Math.max(0, incoming.length - 1)
          }
        }
      }
      return {
        largeLog: {
          ...cur,
          lines: incoming,
          chars: range.content.length,
          end: Math.min(range.size, offset + length),
          offset: range.offset,
          size: range.size,
          mtime: range.mtime,
          loading: false,
          rev: ++largeLogRev,
          lastOp: mode,
          added: 0
        }
      }
    })
  },

  appendLargeLogTail: async () => {
    const current = get().largeLog
    if (!current || current.loading || largeLogTailBusy) return
    largeLogTailBusy = true
    try {
      const st = await call(window.api.sftp.stat(current.sessionId, current.path), {
        silent: true
      })
      if (!st || (st.size === current.size && st.mtime === current.mtime)) return
      /*
       * 增量追尾：窗口已贴着 EOF 且文件只是变长时，只读新增字节并接到尾行上，
       * 不再每 1.5s 重读 1MB 再整体替换。截断/改写/增量过大/逼近上限时退回整窗重读。
       */
      const grow = st.size - current.size
      const incremental =
        current.end === current.size &&
        grow > 0 &&
        grow <= LARGE_LOG_WINDOW &&
        current.chars + grow <= LARGE_LOG_BUFFER_MAX
      const start = incremental ? current.size : Math.max(0, st.size - LARGE_LOG_WINDOW)
      const length = incremental ? grow : LARGE_LOG_WINDOW
      const range = await call(
        window.api.sftp.readRange(current.sessionId, current.path, start, length),
        { silent: true }
      )
      if (!range) return
      set((s) => {
        const cur = s.largeLog
        // 期间用户跳了头部/向上加载：rev 变了，这次追尾结果作废
        if (
          !cur ||
          cur.sessionId !== current.sessionId ||
          cur.path !== current.path ||
          cur.rev !== current.rev ||
          cur.loading
        ) {
          return s
        }
        const end = Math.min(range.size, start + length)
        if (incremental) {
          if (!range.content) return { largeLog: { ...cur, size: range.size, mtime: range.mtime } }
          return {
            largeLog: {
              ...cur,
              lines: prependLines(cur.lines, range.content.split('\n')),
              chars: cur.chars + range.content.length,
              end,
              size: range.size,
              mtime: range.mtime,
              rev: ++largeLogRev,
              lastOp: 'append',
              added: 0
            }
          }
        }
        return {
          largeLog: {
            ...cur,
            lines: range.content.split('\n'),
            chars: range.content.length,
            offset: range.offset,
            end,
            size: range.size,
            mtime: range.mtime,
            rev: ++largeLogRev,
            lastOp: 'append',
            added: 0
          }
        }
      })
    } finally {
      largeLogTailBusy = false
    }
  },

  setLargeLogFollowing: (following) =>
    set((s) => (s.largeLog ? { largeLog: { ...s.largeLog, following } } : s)),

  closeLargeLog: () => set({ largeLog: null }),

  setEditorTabActive: (active) => set({ editorTabActive: active }),

  setEditorDirty: (dirty) => set({ editorDirty: dirty }),

  editorEditSeq: 0,

  noteEditorEdit: () => set((s) => ({ editorEditSeq: s.editorEditSeq + 1, editorConflict: null })),

  finishEditorStream: (streamId) =>
    set((s) =>
      s.editing && s.editing.streamId === streamId
        ? { editing: { ...s.editing, loading: false, streamId: null } }
        : s
    ),

  /*
   * 关闭确认条长在编辑器内部。编辑器不在前台时（用户从文件标签的 × 关闭），
   * 只递增计数会让确认条显示在一块被隐藏的区域里，看起来「点了没反应」。
   * 先把标签切回前台，再发关闭请求。
   */
  requestCloseEditor: () =>
    set((s) => ({
      editorTabActive: true,
      editorCloseRequest: s.editorCloseRequest + 1
    })),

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
      set({ editing: { ...editing, size: savedStat.size, mtime: savedStat.mtime } })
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
  },

  /* ---------------- 远程操作 ---------------- */

  setPathBusy: (sessionId, path, busy) =>
    set((s) => {
      const key = busyPathKey(sessionId, path)
      const exists = s.busyPaths.includes(key)
      if (busy === exists) return s
      return {
        busyPaths: busy
          ? [...s.busyPaths, key]
          : s.busyPaths.filter((p) => p !== key)
      }
    }),

  removeRemote: async (path) => {
    const sessionId = get().sessionId
    if (!sessionId) return
    // 同一行已经在删：忽略重复请求，避免用户以为没点上又点一次
    if (get().busyPaths.includes(busyPathKey(sessionId, path))) return
    get().setPathBusy(sessionId, path, true)
    try {
      const done = await call(window.api.sftp.remove(sessionId, path), {
        errorTitle: tNow('files.ui.err.delete')
      })
      if (done !== null) {
        // 写操作后必须让缓存失效，否则再进这个目录看到的是删除前的旧列表
        invalidateDir(sessionId, remoteDirname(path))
        useToastStore.getState().push({ kind: 'success', title: tNow('files.ui.toast.deleted') })
        await get().refreshRemote()
      }
    } finally {
      get().setPathBusy(sessionId, path, false)
    }
  },

  mkdirRemote: async (name) => {
    const { sessionId, remoteDir } = get()
    if (!sessionId) return
    const done = await call(window.api.sftp.mkdir(sessionId, remoteJoin(remoteDir, name)), {
      errorTitle: tNow('files.ui.err.mkdir')
    })
    if (done !== null) {
      invalidateDir(sessionId, remoteDir)
      await get().refreshRemote()
    }
  },

  renameRemote: async (path, newName) => {
    const sessionId = get().sessionId
    if (!sessionId) return
    if (get().busyPaths.includes(busyPathKey(sessionId, path))) return
    get().setPathBusy(sessionId, path, true)
    try {
      const done = await call(
        window.api.sftp.rename(sessionId, path, remoteJoin(remoteDirname(path), newName)),
        { errorTitle: tNow('files.ui.err.rename') }
      )
      if (done !== null) {
        invalidateDir(sessionId, remoteDirname(path))
        await get().refreshRemote()
      }
    } finally {
      get().setPathBusy(sessionId, path, false)
    }
  },

  chmodRemote: async (path, mode) => {
    const sessionId = get().sessionId
    if (!sessionId) return
    if (get().busyPaths.includes(busyPathKey(sessionId, path))) return
    get().setPathBusy(sessionId, path, true)
    try {
      const done = await call(window.api.sftp.chmod(sessionId, path, mode), {
        errorTitle: tNow('files.ui.err.chmod')
      })
      if (done !== null) {
        invalidateDir(sessionId, remoteDirname(path))
        useToastStore
          .getState()
          .push({
            kind: 'success',
            title: tNow('files.ui.chmodUpdated', { mode: mode.toString(8) })
          })
        await get().refreshRemote()
      }
    } finally {
      get().setPathBusy(sessionId, path, false)
    }
  },

  /* ---------------- 本地操作 ---------------- */

  removeLocal: async (path) => {
    const done = await call(window.api.local.remove([path]), {
      errorTitle: tNow('files.ui.err.delete')
    })
    if (done !== null) {
      useToastStore.getState().push({ kind: 'success', title: tNow('files.ui.toast.deletedLocal') })
      await get().refreshLocal()
    }
  },

  mkdirLocal: async (name) => {
    const { localDir } = get()
    if (!localDir) return
    const done = await call(window.api.local.mkdir(localDir, name), {
      errorTitle: tNow('files.ui.err.mkdir')
    })
    if (done !== null) await get().refreshLocal()
  },

  renameLocal: async (path, newName) => {
    const done = await call(window.api.local.rename(path, localJoin(localDirname(path), newName)), {
      errorTitle: tNow('files.ui.err.rename')
    })
    if (done !== null) await get().refreshLocal()
  }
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
