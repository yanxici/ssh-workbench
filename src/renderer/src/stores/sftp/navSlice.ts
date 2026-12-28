import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { invalidateDir, loadDir, peekDir } from '@/lib/dirCache'
import type { SftpState } from './types'

/** 面板开关、通道模式、双栏导航与刷新 */
export type SftpNavSlice = Pick<
  SftpState,
  | 'setMode'
  | 'clearMode'
  | 'syncMode'
  | 'bumpTree'
  | 'revealInFiles'
  | 'clearRevealRequest'
  | 'openFor'
  | 'close'
  | 'hidePanel'
  | 'navLocal'
  | 'navRemote'
  | 'refreshLocal'
  | 'refreshRemote'
  | 'setLocalSel'
  | 'setRemoteSel'
>

export const createSftpNavSlice: StateCreator<SftpState, [], [], SftpNavSlice> = (set, get) => ({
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
      const validPaths = new Set(files.map((f) => f.path))
      set({
        remoteFiles: files,
        remoteSel: get().remoteSel.filter((p) => validPaths.has(p))
      })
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
  setRemoteSel: (paths) => set({ remoteSel: paths })
})
