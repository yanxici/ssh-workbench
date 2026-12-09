import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionUi } from '@/stores/sessionStore'
import { useSftpStore } from '@/stores/sftpStore'
import { call } from '@/lib/ipc'
import { remoteDirname } from '@/lib/utils'
import { normalizeRemoteDir } from '@/lib/uploadDir'
import { writeDir } from '@/lib/dirCache'
import { cachedHome, rememberHome } from '@/lib/remoteHome'
import { useCwdStore, seedCwdFromHome } from '@/stores/cwdStore'
import { decideFollow, decideInitial, type ExplorerTabKey } from '@/lib/cwdFollow'
import { useSettingsStore } from '@/stores/settingsStore'
import type { SetState } from './explorerHelpers'

export interface ExplorerNav {
  tab: ExplorerTabKey
  setTab: SetState<ExplorerTabKey>
  home: string
  currentDir: string
  openDirs: Set<string>
  selected: string | null
  setSelected: SetState<string | null>
  filter: string
  setFilter: SetState<string>
  follow: boolean
  toggleFollow: () => void
  toggleDir: (path: string) => void
  goto: (dir: string) => void
  /** 定位到某个文件：进入其父目录并选中（身份稳定，可进 effect 依赖） */
  revealPath: (path: string) => void
}

/**
 * 导航状态（Tab / home / 当前目录 / 展开集合 / 选中 / 过滤）与会话生命周期：
 * 通道模式同步、换会话重置、取 home、跟随终端 cd。
 *
 * effect 顺序与拆分前一致：通道模式 → 换会话重置 → 取 home → 序号对齐 → 跟随 → 补跳。
 * onSessionReset 用于同步清理调用方持有的目录数据与对话框状态，必须身份稳定。
 */
export function useExplorerNav(
  session: SessionUi | null,
  onSessionReset: () => void
): ExplorerNav {
  const [tab, setTab] = useState<ExplorerTabKey>('workspace')
  const [home, setHome] = useState<string>('')
  const [currentDir, setCurrentDir] = useState<string>('')
  const [openDirs, setOpenDirs] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const syncMode = useSftpStore((s) => s.syncMode)
  /* 当前目录同理：跟随终端的 effect 不该因为「用户自己换了目录」而重跑一遍 */
  const currentDirRef = useRef(currentDir)
  currentDirRef.current = currentDir

  const sessionId = session?.id ?? null
  const connected = session?.status === 'connected'

  /*
   * 切会话（或刚连上）时补一次通道模式拉取。
   * 降级只在「第一次用到文件通道」时才会被主进程发现并广播；如果那个时刻
   * 用户还没打开这个面板，事件早就过去了，只能主动问一次才不会少一帧角标。
   */
  useEffect(() => {
    if (sessionId && connected) void syncMode(sessionId)
  }, [sessionId, connected, syncMode])

  /*
   * 「跟随终端 cd」开关。缺省按开处理（`!== false`）：老配置里没有这个键，
   * 而绝大多数人第一次用就期待它生效；不想被跟随的人可以一键关掉。
   */
  const followPref = useSettingsStore((s) => s.settings.filesFollowTerminalCwd)
  const updateSettings = useSettingsStore((s) => s.update)
  const follow = followPref !== false
  /* 跟随开关也留一份 ref：会话切换的 effect 只依赖 sessionId，
   * 读 ref 才不会因为用户中途开关开关而重跑整段初始化 */
  const followRef = useRef(follow)
  followRef.current = follow
  /* 同理留一份 Tab 的 ref：换会话且没有已知 cwd 时，不该把用户选的 Tab 也重置 */
  const tabRef = useRef(tab)
  tabRef.current = tab

  /* 终端 cwd 的「事件序号」与路径：序号变一次 = 用户又 cd 了一次（哪怕路径没变） */
  const cwdSeq = useCwdStore((s) => (sessionId ? (s.seq[sessionId] ?? 0) : 0))
  const cwdPath = useCwdStore((s) => (sessionId ? (s.path[sessionId] ?? '') : ''))
  /** 已经跟随过的序号：避免同一事件被重渲染重复消费 */
  const followedSeqRef = useRef(0)

  /* ---------- 取 home（决定「主目录」快捷入口与初始路径） ---------- */
  /**
   * 换会话先把面板状态清干净。
   *
   * 之前这段缺失：currentDir 会带着上个会话的路径留在新会话里，而下面的
   * home effect 用的是 `normalizeRemoteDir(cur) || h` —— cur 非空就保留，
   * 于是新会话打开就停在**上一个机器**的目录上（对端根本没有这个路径）。
   *
   * 清空后立刻用本会话已知的终端 cwd 兜底：用户先 `cd` 再第一次打开文件面板时，
   * 面板应该直接落在他刚去的地方，而不是弹回 home 让他再点一遍。
   *
   * 但只把 currentDir 设对**不够**（这正是 v1.5.1 的跟随「看起来没生效」的原因）：
   * 面板默认停在「工作区」Tab，那是一列常用位置快捷入口，不是目录树。用户 cd
   * 完点开文件面板，看到的仍然是「主目录 / 根目录 / 临时目录…」，自然觉得没跟。
   * 所以这时要连 Tab 一起定到「文件系统」—— 见 `decideInitial`。
   */
  useEffect(() => {
    const knownCwd = sessionId ? normalizeRemoteDir(useCwdStore.getState().path[sessionId] ?? '') : ''
    const init = decideInitial({
      knownCwd,
      follow: followRef.current,
      // 用 ref 而不是硬编码 'workspace'：切会话时用户可能正停在目录树里，
      // 新会话没有已知 cwd 就把人家踢回快捷入口，反而更烦。
      tab: tabRef.current
    })
    setCurrentDir(init.dir)
    setTab(init.tab)
    setHome('')
    setOpenDirs(new Set())
    setSelected(null)
    // 目录数据、确认框、右键菜单由调用方清理（见 onSessionReset）
    onSessionReset()
    // 过滤词属于上一台主机/上一个目录的语境，换会话不清会让人误以为新目录是空的
    setFilter('')
    // onSessionReset 由调用方用 useCallback 定住身份，进依赖数组不会让本 effect 重跑
  }, [sessionId, onSessionReset])

  useEffect(() => {
    if (!sessionId || !connected) {
      setHome('')
      setCurrentDir('')
      return
    }
    // 渲染层缓存命中时同步拿到 home：本轮就发 readdir，少一个 IPC 往返的等待
    const known = cachedHome(sessionId)
    if (known) {
      setHome(known)
      setCurrentDir((cur) => normalizeRemoteDir(cur) || known)
      seedCwdFromHome(sessionId, known)
      return
    }
    let cancelled = false
    // bootstrap：主进程里把 realpath(home) 和 home 的 readdir 连着做完，
    // 一次 IPC 返回。旧链路是先 home() 再等渲染层 setState 后发 list()，
    // 用户点开的瞬间要白等两个 RTT（第二个纯粹是调度）。
    void call(window.api.sftp.bootstrap(sessionId), { silent: true }).then((res) => {
      if (cancelled) return
      if (!res) {
        // bootstrap 失败（老服务器不支持、或目录不可读）：退回原来的两步走
        void call(window.api.sftp.home(sessionId), { silent: true }).then((dir) => {
          if (cancelled) return
          const h = normalizeRemoteDir(dir)
          rememberHome(sessionId, h)
          setHome(h)
          setCurrentDir((cur) => normalizeRemoteDir(cur) || h)
          seedCwdFromHome(sessionId, h)
        })
        return
      }
      const h = normalizeRemoteDir(res.home)
      rememberHome(sessionId, h)
      writeDir(sessionId, h, res.files)
      setHome(h)
      setCurrentDir((cur) => normalizeRemoteDir(cur) || h)
      seedCwdFromHome(sessionId, h)
    })
    return () => {
      cancelled = true
    }
  }, [sessionId, connected])

  /** 会话切走时把序号对齐，避免「切回来被上一次的 cwd 拽走」 */
  useEffect(() => {
    followedSeqRef.current = useCwdStore.getState().seq[sessionId ?? ''] ?? 0
  }, [sessionId])

  /**
   * 跟随终端的 `cd`：cwd 的**事件序号**一变，就把面板切过去。
   *
   * 为什么看序号而不是比较路径串：`cd /opt` → 手动在侧栏逛到 /etc → 再
   * `cd /opt`，路径完全没变，但用户的意图是「回到 /opt 去」。只比字符串会把
   * 这次命令当成无变化而漏掉，序号就一定不会漏。
   *
   * 判定本身在 `decideFollow` 里（纯函数、可单测）。这里只管把结果落到 UI：
   * 换目录 = 上一棵树的展开状态作废（与 goto() 一致），并确保 Tab 停在目录树 ——
   * 否则用户会停在「工作区」快捷入口那一列，看着像没跟。
   */
  useEffect(() => {
    const decision = decideFollow({
      seq: cwdSeq,
      followedSeq: followedSeqRef.current,
      path: cwdPath,
      currentDir: currentDirRef.current,
      connected,
      follow
    })
    if (decision.followedSeq !== followedSeqRef.current) {
      followedSeqRef.current = decision.followedSeq
    }
    if (!decision.jump) return
    setOpenDirs(new Set())
    setSelected(null)
    setCurrentDir(decision.jump)
    setTab('fs')
  }, [sessionId, connected, follow, cwdSeq, cwdPath])

  /**
   * 用户手动把「跟随」重新打开时，立刻补跳一次到终端当前目录。
   *
   * 少了这一步的体感是：用户发现没跟 → 去设置里关掉再打开 → 还是没动 →
   * 只能手动在侧栏点一遍。既然开关的语义是「跟住终端」，打开的那一瞬就该对齐，
   * 而不是等用户下一次 cd。
   */
  const prevFollowRef = useRef(follow)
  useEffect(() => {
    const was = prevFollowRef.current
    prevFollowRef.current = follow
    if (was || !follow || !connected || !cwdPath) return
    const target = normalizeRemoteDir(cwdPath)
    if (!target || currentDirRef.current === target) return
    setOpenDirs(new Set())
    setSelected(null)
    setCurrentDir(target)
    setTab('fs')
  }, [follow, connected, cwdPath])

  const toggleDir = (path: string): void => {
    setOpenDirs((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const goto = (dir: string): void => {
    setCurrentDir(dir)
    setOpenDirs(new Set())
    setSelected(null)
    setTab('fs')
  }

  const revealPath = useCallback((path: string): void => {
    setTab('fs')
    setCurrentDir(remoteDirname(path))
    setOpenDirs(new Set())
    setSelected(path)
  }, [])

  const toggleFollow = (): void => {
    void updateSettings({ filesFollowTerminalCwd: !follow })
  }

  return {
    tab,
    setTab,
    home,
    currentDir,
    openDirs,
    selected,
    setSelected,
    filter,
    setFilter,
    follow,
    toggleFollow,
    toggleDir,
    goto,
    revealPath
  }
}
