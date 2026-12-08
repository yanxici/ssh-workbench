import type * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import {
  ChevronRight,
  Download,
  Folder,
  File as FileIcon,
  FileText,
  FolderOpen,
  FolderPlus,
  FolderTree,
  FolderUp,
  HardDrive,
  Home,
  LayoutGrid,
  Loader2,
  Link2,
  Link2Off,
  Pencil,
  Plus,
  RefreshCw,
  Terminal,
  Upload
} from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import type { SessionUi } from '@/stores/sessionStore'
import { busyPathKey, useSftpStore } from '@/stores/sftpStore'
import { ShellModeBadge } from './ShellModeBadge'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { cn, formatBytes, remoteDirname, remoteJoin } from '@/lib/utils'
import { normalizeRemoteDir } from '@/lib/uploadDir'
import { invalidateDir, loadDirs, peekDir, writeDir } from '@/lib/dirCache'
import { requestDirs } from '@/lib/dirLoader'
import { cachedHome, rememberHome } from '@/lib/remoteHome'
import { useCwdStore, seedCwdFromHome } from '@/stores/cwdStore'
import { decideFollow, decideInitial, type ExplorerTabKey } from '@/lib/cwdFollow'
import { useSettingsStore } from '@/stores/settingsStore'
import { UploadTargetDialog } from './UploadTargetDialog'
import { TransferTab } from './TransferTab'
import { useUploadTarget } from './useUploadTarget'
import { FileFilterBar } from './FileFilterBar'
import { type I18nKey, tNow, useI18n } from '@/i18n'
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  useContextMenu,
  type MenuEntry
} from '@/components/ui'

/**
 * 侧栏文件面板：工作区 / 文件系统 两个 Tab。
 *
 * - 「工作区」= 常用位置快捷入口（home、/、/tmp、/var/log、/etc），点一下跳到该目录；
 * - 「文件系统」= 真正的远端目录树，点目录逐级下钻，顶部面包屑可回跳；
 * - 两者共用同一个 currentDir，所以从快捷入口点进去之后，面包屑继续可用。
 *
 * 为什么不用 <SessionFileTree>：那个是给「贴着终端的一栏」设计的，带有自己的
 * 工具栏与关闭按钮，塞进侧栏会跟活动栏形成两套导航。这里按新外观重做一层，
 * 数据仍走同一套 sftp IPC，功能不缩减（双击目录=进入、双击文件=打开编辑器）。
 */

/**
 * 空闲预取的目录上限。
 *
 * 取 6 是因为典型目录里用户下一步最可能点的是前几个子目录（列表已按
 * 目录优先+名称排序，用户视线也落在上半屏）。再多就是拿链路带宽赌命中率：
 * 每条预取在慢链路上都要占一个 SFTP 通道槽位，反而拖慢用户真正点开的那一个。
 */
const PREFETCH_DIRS = 6

/**
 * 虚拟列表的行高估值。行本身是 h-6（24px），标准密度下 CSS 把它拉到 28px；
 * 实际高度由 measureElement 实测，估值只影响首帧滚动条长度。
 */
const ROW_EST = 24
/** 列表上下留白：原来是滚动容器的 py-1，虚拟化后交给虚拟器计算，scrollToIndex 才不会差 4px */
const LIST_PAD = 4

/** 虚拟行 key：展开失败的占位行与目录行同 path，必须区分 */
function rowKey(row: TreeNode): string {
  return row.error ? `${row.file.path}\u0000err` : row.file.path
}

/**
 * 虚拟化会卸载视口外的行。若焦点行被滚出去卸载，DOM 焦点会掉回 body，
 * 之后的方向键/Enter/Delete 全部失效。所以焦点行无论在不在视口都额外渲染。
 */
function keepFocused(base: number[], idx: number | undefined): number[] {
  if (idx === undefined || base.includes(idx)) return base
  return [...base, idx].sort((a, b) => a - b)
}

const WORKSPACE_SPOTS: Array<{ labelKey: I18nKey; get: (home: string) => string; icon: React.JSX.Element }> =
  [
    { labelKey: 'files.ui.spot.home', get: (h) => h || '/', icon: <Home size={13} /> },
    { labelKey: 'files.ui.spot.root', get: () => '/', icon: <HardDrive size={13} /> },
    { labelKey: 'files.ui.spot.tmp', get: () => '/tmp', icon: <Folder size={13} /> },
    { labelKey: 'files.ui.spot.varLog', get: () => '/var/log', icon: <FileText size={13} /> },
    { labelKey: 'files.ui.spot.etc', get: () => '/etc', icon: <Folder size={13} /> }
  ]

interface TreeNode {
  file: RemoteFile
  depth: number
  /** 展开失败时在该目录下显示的一行提示（file 是占位，不可点） */
  error?: string
}

export function FileExplorer({
  session,
  onBrowseSessions
}: {
  /** 当前活动会话；未连接时展示引导 */
  session: SessionUi | null
  onBrowseSessions: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [tab, setTab] = useState<ExplorerTabKey>('workspace')
  const [home, setHome] = useState<string>('')
  const [currentDir, setCurrentDir] = useState<string>('')
  const [openDirs, setOpenDirs] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [loading, setLoading] = useState(false)
  const version = useSftpStore((s) => s.treeVersion)
  const bumpTree = useSftpStore((s) => s.bumpTree)
  const syncMode = useSftpStore((s) => s.syncMode)
  const openEditor = useSftpStore((s) => s.openEditor)
  const openingEditor = useSftpStore((s) => s.openingEditor)
  const busyPaths = useSftpStore((s) => s.busyPaths)
  const setPathBusy = useSftpStore((s) => s.setPathBusy)
  const revealRequest = useSftpStore((s) => s.revealRequest)
  const clearRevealRequest = useSftpStore((s) => s.clearRevealRequest)
  const downloadToStore = useSftpStore((s) => s.downloadTo)
  const downloadDefault = useSftpStore((s) => s.downloadToDefault)
  /* 展开状态在 effect 里也要读（不想因为它变化就整条 effect 重跑） */
  const openDirsRef = useRef(openDirs)
  openDirsRef.current = openDirs
  /* 当前目录同理：跟随终端的 effect 不该因为「用户自己换了目录」而重跑一遍 */
  const currentDirRef = useRef(currentDir)
  currentDirRef.current = currentDir
  /* 右键目标：命中某一行 → 该行；点在空白处 → 当前目录（菜单里下载/新建/上传都落在它上面） */
  const { menu, openMenu, closeMenu } = useContextMenu<RemoteFile | null>()
  const [dialog, setDialog] = useState<null | 'mkdir' | 'rename'>(null)
  const [menuTarget, setMenuTarget] = useState<RemoteFile | null>(null)
  const [pendingDelete, setPendingDelete] = useState<RemoteFile | null>(null)

  const sessionId = session?.id ?? null
  const connected = session?.status === 'connected'
  /** 行级忙碌判定用 Set：busyPaths 通常只有 0-2 项，Set 化后每行 O(1) */
  const busySet = useMemo(() => new Set(busyPaths), [busyPaths])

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
    /*
     * 换会话必须把这些一起清掉，否则两台机器上同名路径（/root、/tmp…）会串味：
     *   - subDirs / pendingRef：上一台主机的子目录列表会被当成这一台的直接上屏
     *   - lastSigRef：签名只含目录名时，「同目录、不同主机」判定成没换 → 不重拉
     *   - pendingDelete / dialog：确认框留着上一台的文件路径，回车就删到新主机上
     */
    setSubDirs(new Map())
    setDirErrors(new Map())
    pendingRef.current.clear()
    lastSigRef.current = ''
    setPendingDelete(null)
    setDialog(null)
    setMenuTarget(null)
    /*
     * 目录列表本身也要清：setRoots(null) 让下面那条 effect 在新会话的
     * currentDir 就绪前不渲染上一台主机的文件（否则两台机器同名目录会
     * 闪一帧别人的文件）。右键菜单是纯 UI 状态，换会话后指向的是已经不
     * 存在的行，不关就会对着空指针操作。
     */
    setRoots(null)
    setRootError(null)
    // 过滤词属于上一台主机/上一个目录的语境，换会话不清会让人误以为新目录是空的
    setFilter('')
    closeMenu()
    // closeMenu 由 useContextMenu 用 useCallback 定住身份，进依赖数组不会让本 effect 重跑
  }, [sessionId, closeMenu])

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

  /* ---------- 拉取目录：统一走下面的 loadDirs 批次（根 + 已展开一条 IPC） ---------- */

  /* ---------- 目录树数据：根目录一份 + 每个展开目录一份，按需加载 ---------- */
  /**
   * 旧逻辑的病根（就是「打开特别慢」的来源）：
   *
   *   useEffect(..., [currentDir, openDirs, version]) 里做 `walk()`，而 walk 是
   *   `await walk(child)` 的串行 DFS。于是每展开一层目录，整个 effect 重跑，
   *   从 currentDir 起把**所有已加载过的父目录再 readdir 一遍**。展开到第 N 层
   *   就是 N 次串行往返；每次展开都重新付一遍。RTT 100ms 的机器上，展开三层
   *   就已经是一秒多的卡顿，而且越展开越慢。
   *
   * 现在拆成两件事：
   *   1) 数据：根目录一个 effect，已展开目录一个 effect（并发补齐、命中缓存就
   *      不请求），互不牵连 —— 展开第 N 层只发第 N 层那一条 readdir；
   *   2) 渲染：`rows` 由 useMemo 在内存里拼出来，纯计算，不发请求。
   *
   * 另外所有读取都走 `@/lib/dirCache`：切目录、折叠再展开、切走再切回都是
   * 内存命中；根目录用 stale-while-revalidate，过期也先上屏不空等。
   */
  const [roots, setRoots] = useState<{ dir: string; files: RemoteFile[] } | null>(null)
  const [rootError, setRootError] = useState<string | null>(null)
  const [subDirs, setSubDirs] = useState<Map<string, RemoteFile[]>>(new Map())
  /** 子目录读取失败的原因：失败目录在树里显示一行错误，而不是永远转圈 */
  const [dirErrors, setDirErrors] = useState<Map<string, string>>(new Map())
  /** 在途的目录集合：避免同一目录被两轮 effect 同时请求 */
  const pendingRef = useRef<Set<string>>(new Set())
  /** 上一次的「目录\0版本」签名：用来区分「换了目录」和「用户按了刷新」 */
  const lastSigRef = useRef<string>('')
  /** 会话引用：迟到的响应不能写进新会话的树 */
  const sessionRef = useRef<string | null>(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    if (!sessionId || !connected || !currentDir) return
    let cancelled = false

    // 签名带 sessionId：两台主机停在同名目录时，不能被判定成「没换」
    const dirKey = `${sessionId}\u0000${currentDir}\u0000`
    const sig = `${dirKey}${version}`
    const prevSig = lastSigRef.current
    lastSigRef.current = sig
    /* 同目录但版本号变了 = 上传/删除/改名/点刷新 → 强制重拉（绕过 5s 新鲜期） */
    const forced = prevSig.startsWith(dirKey) && prevSig !== sig
    /* 换目录 / 换会话 → 上一层留下的展开数据全部作废 */
    if (!prevSig.startsWith(dirKey)) {
      pendingRef.current.clear()
      setSubDirs((prev) => (prev.size === 0 ? prev : new Map()))
      setDirErrors((prev) => (prev.size === 0 ? prev : new Map()))
    }
    /*
     * 刷新（forced）：只让缓存失效，**不清空 subDirs**。
     *
     * 原来这里 setSubDirs(new Map()) —— 展开树的数据被抹掉，第二个 effect 于是
     * 把每个已展开目录都当成「待补」，整棵树重拉一遍；而且清空那一刻整棵树
     * 先塌成「加载中」，等数据回来再长回去。用户看到的就是「点刷新，慢慢转，
     * 树还闪一下」。
     *
     * 现在保留旧数据（先上屏不闪），缓存失效后再用**一次批量请求**把
     * 这批目录重新验证一遍（见下面 refetchOpen）。
     */
    const openNow = [...openDirsRef.current]
    if (forced) {
      for (const d of openNow) invalidateDir(sessionId, d)
    }

    const hit = peekDir(sessionId, currentDir)
    if (hit.cached) {
      // 有缓存就立刻上屏（过期也先给，界面不空着等往返）
      setRoots({ dir: currentDir, files: hit.cached.files })
      setRootError(null)
      if (!forced && hit.fresh) return
    }

    /*
     * forced（点刷新 / 写操作后）即使有缓存也要进 loading：
     * 否则按钮点下去毫无反馈 —— 用户看到的就是「按不动」。
     */
    setLoading(!hit.cached || forced)

    /*
     * 根目录单独 await —— 转圈只等这一个 readdir。
     *
     * 换目录（非 forced）时 openNow 里的目录属于上一棵树，只拉根目录，
     * 展开层级由下面的「批量补齐」effect 接手。
     */
    void loadDirs(sessionId, [currentDir], (missing) => requestDirs(sessionId, missing), forced)
      .then((res) => {
        if (cancelled || sessionRef.current !== sessionId) return
        setRoots({ dir: currentDir, files: res.files[currentDir] ?? [] })
        setRootError(res.errors[currentDir] ? tNow('files.ui.readDirFailed') : null)
      })
      .catch(() => {
        if (cancelled || sessionRef.current !== sessionId) return
        setRootError(tNow('files.ui.readDirFailed'))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    /*
     * 已展开的子目录：**后台重验**，不参与转圈。
     *
     * 要重验的目录数是 1 + 已展开层数，主进程并发上限 8，超过就排队，
     * 转圈时长等于「最慢那一批」。而用户点的是「刷新当前目录」，要看的是根目录的
     * 新内容 —— 让子目录拖住转圈，观感就是「点一下，等半天」。所以根目录 await
     * （转圈随它结束），子目录另发一批，回来静默替换。
     *
     * 必须落到下一个 tick：`requestDirs` 按「同一帧内的调用」合批，同步发的话根目录
     * 和子目录又被合并成一条 listMany，等于没拆。
     */
    const childTimer =
      forced && openNow.length > 0
        ? setTimeout(() => {
            for (const d of openNow) pendingRef.current.add(d)
            void loadDirs(sessionId, openNow, (m) => requestDirs(sessionId, m), true)
              .then((res) => {
                for (const d of openNow) pendingRef.current.delete(d)
                if (cancelled || sessionRef.current !== sessionId) return
                setSubDirs((prev) => {
                  const next = new Map(prev)
                  for (const d of openNow) next.set(d, res.files[d] ?? [])
                  return next
                })
                setDirErrors((prev) => {
                  const failed = openNow.filter((d) => res.errors[d])
                  if (failed.length === 0 && openNow.every((d) => !prev.has(d))) return prev
                  const next = new Map(prev)
                  for (const d of openNow) {
                    if (res.errors[d]) next.set(d, res.errors[d])
                    else next.delete(d)
                  }
                  return next
                })
              })
              .catch(() => {
                for (const d of openNow) pendingRef.current.delete(d)
              })
          }, 0)
        : null

    return () => {
      cancelled = true
      if (childTimer !== null) clearTimeout(childTimer)
    }
    // openDirs 不进依赖：展开/折叠不该触发根目录重拉。
    // （openDirs 只在下面的「批量补齐」effect 里被读，这里不引用它——所以不需要 disable 注释。）
  }, [sessionId, connected, currentDir, version])

  /**
   * 已展开但还没数据的目录：**一轮批量补齐**。
   *
   * 旧版是串行 DFS（每展开一层，整个 effect 重跑、把所有父目录再 readdir 一遍）；
   * 上一版改成了 Promise.all 并发，但仍是「一个目录一条 IPC」——N 个目录就是
   * N 次渲染↔主进程的调度往返，慢链路上这部分比远端 readdir 本身还贵。
   *
   * 现在把这一轮要补的目录一次性交给 `requestDirs`，它在同一帧内合并、压成
   * 一条 IPC 发出去（主进程内部再并发 8 路 readdir），一次 RTT 拿回整批。
   * 依赖里带 subDirs：补齐后写回 → 再跑一轮 → 没有待办就立刻 return，自然收敛。
   */
  useEffect(() => {
    if (!sessionId || !connected || !roots) return
    const sid = sessionId

    const known = new Set<string>([roots.dir, ...subDirs.keys()])
    const todo = [...openDirs].filter((d) => !known.has(d) && !pendingRef.current.has(d))
    if (todo.length === 0) return

    for (const d of todo) pendingRef.current.add(d)
    void loadDirs(sid, todo, (missing) => requestDirs(sid, missing)).then((res) => {
      for (const d of todo) pendingRef.current.delete(d)
      if (sessionRef.current !== sid) return
      setSubDirs((prev) => {
        const next = new Map(prev)
        for (const d of todo) {
          // 读失败也写一个空数组：否则这个目录会一直被当成"待补"反复请求，
          // 失败目录改成显示一行错误提示（见 dirErrors）
          next.set(d, res.files[d] ?? [])
        }
        return next
      })
      setDirErrors((prev) => {
        const failed = todo.filter((d) => res.errors[d])
        // 只改本次涉及的目录：别的分支的错误状态不该被这轮顺手清掉
        const next = new Map(prev)
        for (const d of failed) next.set(d, res.errors[d])
        for (const d of todo) if (!res.errors[d]) next.delete(d)
        if (next.size === prev.size && [...next].every(([k, v]) => prev.get(k) === v)) return prev
        return next
      })
    })
  }, [sessionId, connected, roots, openDirs, subDirs])

  /**
   * 空闲预取一层子目录。
   *
   * 用户的真实动作是「看一眼目录 → 点开某个子目录」。首屏出来后到用户点击之间
   * 通常有 300ms~2s 的空档，这段时间链路是闲的 —— 与其等用户点了再付一个 RTT，
   * 不如在空闲时把当前目录下最可能的几个子目录先批量读回来写进缓存。
   *
   * 约束：
   * - 只预取一层、最多 PREFETCH_DIRS 个，且只读目录不放业务状态；
   * - 用 requestIdleCallback（不支持时退回 setTimeout），不抢首屏的带宽与主线程；
   * - 只写 dirCache，不写 subDirs —— 不触发重渲染，展开时由 loadDirs 命中。
   */
  useEffect(() => {
    if (!sessionId || !connected || !roots) return
    const sid = sessionId
    const targets = roots.files
      .filter((f) => f.type === 'directory' || f.type === 'symlink')
      .slice(0, PREFETCH_DIRS)
      .map((f) => f.path)
      .filter((p) => !peekDir(sid, p).cached)
    if (targets.length === 0) return

    let cancelled = false
    const run = (): void => {
      if (cancelled || sessionRef.current !== sid) return
      void loadDirs(sid, targets, (missing) => requestDirs(sid, missing))
    }
    const idle = (
      window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      }
    ).requestIdleCallback
    if (typeof idle === 'function') {
      const id = idle(run, { timeout: 1500 })
      return () => {
        cancelled = true
        ;(
          window as unknown as { cancelIdleCallback?: (id: number) => void }
        ).cancelIdleCallback?.(id)
      }
    }
    const timer = setTimeout(run, 400)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [sessionId, connected, roots])

  /** 扁平行：从 roots 起，按 openDirs 递归拼装（纯内存，不发请求） */
  const rows = useMemo<TreeNode[] | null>(() => {
    if (!roots) return null
    const out: TreeNode[] = []
    const seen = new Set<string>()
    const walk = (dir: string, depth: number, files: RemoteFile[]): void => {
      if (seen.has(dir)) return
      seen.add(dir)
      // 目录在前、文件在后，各自按名称排序（与 VS Code 一致）
      const sorted = [...files].sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
        return a.name.localeCompare(b.name, 'en')
      })
      for (const f of sorted) {
        out.push({ file: f, depth })
        if (f.type === 'directory' && openDirs.has(f.path)) {
          const failed = dirErrors.get(f.path)
          if (failed) out.push({ file: f, depth: depth + 1, error: failed })
          else {
            const kids = subDirs.get(f.path)
            if (kids) walk(f.path, depth + 1, kids)
          }
        }
      }
    }
    walk(roots.dir, 0, roots.files)
    return out
  }, [roots, subDirs, openDirs, dirErrors])

  const filteredRows = useMemo(() => {
    if (!rows) return null
    const needle = filter.trim().toLowerCase()
    if (!needle) return rows
    return rows.filter((row) => row.file.name.toLowerCase().includes(needle))
  }, [rows, filter])

  /*
   * 虚拟滚动。原来截断到 300 行再给「展开更多」按钮：几千项的目录要么看不全，
   * 要么点了之后一次性铺满卡主线程。窗口化后 DOM 里只有视口附近几十行。
   *
   * 行高用 measureElement 实测而不是写死：标准密度会把 file-row-cv 拉到 28px，
   * 写死 24 会让行互相压住。必须放在下面「未连接」的早退之前（hooks 顺序）。
   */
  const scrollRef = useRef<HTMLDivElement>(null)
  /** 已挂载的可聚焦行：键盘导航时按 key 找 DOM，避免对任意路径做 CSS 转义 */
  const rowEls = useRef(new Map<string, HTMLElement>())
  /** 当前持有键盘焦点的行 key（见 keepFocused） */
  const focusKeyRef = useRef<string | null>(null)
  /** 键盘导航的目标行尚未挂载时记在这里，挂载那一刻再 focus */
  const pendingFocusRef = useRef<string | null>(null)
  const listRows = useMemo(() => filteredRows ?? [], [filteredRows])
  const rowIndex = useMemo(() => {
    const m = new Map<string, number>()
    listRows.forEach((r, i) => m.set(rowKey(r), i))
    return m
  }, [listRows])
  const vrow = useVirtualizer({
    count: listRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_EST,
    getItemKey: (i) => (listRows[i] ? rowKey(listRows[i]) : i),
    paddingStart: LIST_PAD,
    paddingEnd: LIST_PAD,
    overscan: 8,
    rangeExtractor: (range) =>
      keepFocused(defaultRangeExtractor(range), rowIndex.get(focusKeyRef.current ?? ''))
  })

  /** 键盘移焦：虚拟列表可能未挂载目标行，先 scrollToIndex 并记 pendingFocusRef，挂载后立即补焦 */
  const focusRowAt = (idx: number): void => {
    const target = listRows[idx]
    if (!target || target.error) return
    const targetKey = rowKey(target)
    focusKeyRef.current = targetKey
    setSelected(target.file.path)
    vrow.scrollToIndex(idx, { align: 'auto' })
    const el = rowEls.current.get(targetKey)
    if (el) {
      pendingFocusRef.current = null
      el.focus({ preventScroll: true })
    } else {
      pendingFocusRef.current = targetKey
    }
  }

  const moveFocus = (fromIdx: number, delta: 1 | -1): void => {
    for (let i = fromIdx + delta; i >= 0 && i < listRows.length; i += delta) {
      if (!listRows[i].error) {
        focusRowAt(i)
        return
      }
    }
  }

  const error = rootError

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

  useEffect(() => {
    if (!revealRequest || revealRequest.sessionId !== session?.id) return
    setTab('fs')
    setCurrentDir(remoteDirname(revealRequest.path))
    setOpenDirs(new Set())
    setSelected(revealRequest.path)
    clearRevealRequest()
  }, [revealRequest, session?.id, clearRevealRequest])

  /* ---------- 上传：先选目标目录，再选本地文件 ---------- */
  /** 「确认目标目录 → 弹文件对话框」状态机，与文件树共用同一份实现 */
  const uploadTarget = useUploadTarget(sessionId, bumpTree)

  const openUpload = (): Promise<void> =>
    uploadTarget.request(
      currentDir,
      currentDir
        ? t('files.ui.explorer.currentBrowse', { dir: currentDir })
        : t('files.ui.explorer.noDirHint')
    )

  /**
   * 上传文件夹：同样先让用户确认**远端目标目录**（可以逐级进子目录），
   * 再弹系统的本地文件夹选择框。以前这里直接跳系统框，落点只能是当前目录，
   * 想传到别的（下级）目录根本没法表达。
   */
  const openUploadFolder = async (dir?: string): Promise<void> => {
    await uploadTarget.request(
      dir ?? currentDir,
      dir
        ? t('files.ui.explorer.targetFromSelection', { dir })
        : t('files.ui.explorer.pickFolderHint'),
      'folder'
    )
  }

  /* ---------- 右键菜单动作 ---------- */

  /** 上传到指定目录（右键「上传文件到此处」与空白处右键共用） */
  const openUploadTo = (dir: string): Promise<void> =>
    uploadTarget.request(dir, t('files.ui.explorer.targetFromSelection', { dir }))

  /** 下载：执行链路在 sftpStore.downloadTo / downloadToDefault，这里只做转发 */
  const downloadTo = (paths: string[], localDir?: string): Promise<unknown> =>
    downloadToStore(sessionId, paths, localDir)
  const downloadToDefault = (paths: string[]): Promise<unknown> =>
    downloadDefault(sessionId, paths)

  const mkdirAt = async (parent: string, name: string): Promise<void> => {
    if (!sessionId) return
    const done = await call(window.api.sftp.mkdir(sessionId, remoteJoin(parent, name)), {
      errorTitle: t('files.ui.err.mkdir')
    })
    if (done !== null) bumpTree()
  }

  const renameTo = async (target: RemoteFile, name: string): Promise<void> => {
    if (!sessionId) return
    if (busySet.has(busyPathKey(sessionId, target.path))) return
    setPathBusy(sessionId, target.path, true)
    try {
      const done = await call(
        window.api.sftp.rename(sessionId, target.path, remoteJoin(remoteDirname(target.path), name)),
        { errorTitle: t('files.ui.err.rename') }
      )
      if (done !== null) bumpTree()
    } finally {
      setPathBusy(sessionId, target.path, false)
    }
  }

  const removeAt = async (target: RemoteFile): Promise<void> => {
    if (!sessionId) return
    if (busySet.has(busyPathKey(sessionId, target.path))) return
    setPathBusy(sessionId, target.path, true)
    try {
      const ok = await call(window.api.sftp.remove(sessionId, target.path), {
        errorTitle: t('files.ui.err.delete')
      })
      if (ok !== null) {
        useToastStore.getState().push({
          kind: 'success',
          title: t('files.ui.toast.deletedItem', { name: target.name })
        })
        bumpTree()
      }
    } finally {
      setPathBusy(sessionId, target.path, false)
    }
  }

  /** 当前右键的目标集合：行 → 该行；空白处 → 当前目录 */
  const menuItems = (target: RemoteFile | null): MenuEntry[] => {
    /*
     * 文件行的目标目录是它自己所在的目录，不是 currentDir：
     * 树里能右键到展开深处的文件，用 currentDir 会把上传/新建落在外层目录。
     */
    const dir = target
      ? target.type === 'directory'
        ? target.path
        : remoteDirname(target.path)
      : currentDir
    // 正在删除/改名/改权限（或正在被打开）的行不允许再派发操作
    const locked = target
      ? busySet.has(busyPathKey(sessionId ?? '', target.path)) ||
        (openingEditor?.sessionId === sessionId && openingEditor?.path === target.path)
      : false
    return [
      ...(target && target.type !== 'directory'
        ? [
            {
              label: t('files.ui.edit'),
              icon: <Pencil size={12} />,
              disabled: locked,
              onClick: () => void openEditor(sessionId, target.path)
            },
            {
              label: t('files.ui.openWithLocal'),
              icon: <FileText size={12} />,
              disabled: locked || !sessionId,
              onClick: () => {
                if (!sessionId) return
                void call(window.api.sftp.openWithLocal(sessionId, target.path), {
                  errorTitle: t('files.ui.openWithLocal')
                })
              }
            }
          ]
        : []),
      {
        label: target
          ? target.type === 'directory'
            ? t('files.ui.explorer.downloadDir')
            : t('files.ui.explorer.download')
          : t('files.ui.explorer.downloadCurrent'),
        icon: <Download size={12} />,
        disabled: !target && !currentDir,
        onClick: () => void downloadTo([target ? target.path : currentDir])
      },
      {
        label: t('files.ui.explorer.downloadDefault'),
        icon: <Download size={12} />,
        disabled: !target && !currentDir,
        onClick: () => void downloadToDefault([target ? target.path : currentDir])
      },
      {
        label:
          target?.type === 'directory'
            ? t('files.ui.explorer.uploadFileHere')
            : t('files.ui.explorer.uploadFileDir'),
        icon: <Upload size={12} />,
        separatorBefore: true,
        disabled: !dir,
        onClick: () => void openUploadTo(dir)
      },
      {
        label:
          target?.type === 'directory'
            ? t('files.ui.explorer.uploadFolderHere')
            : t('files.ui.explorer.uploadFolderDir'),
        icon: <FolderUp size={12} />,
        disabled: !dir,
        onClick: () => void openUploadFolder(dir)
      },
      {
        label: t('files.ui.newFolder'),
        icon: <FolderPlus size={12} />,
        disabled: !dir,
        onClick: () => setDialog('mkdir')
      },
      ...(target
        ? [
            {
              label: t('files.ui.rename'),
              separatorBefore: true,
              disabled: locked,
              onClick: () => setDialog('rename')
            },
            {
              label:
                target.type === 'directory'
                  ? t('files.ui.explorer.deleteDir')
                  : t('files.ui.delete'),
              danger: true,
              disabled: locked,
              onClick: () => setPendingDelete(target)
            }
          ]
        : [])
    ]
  }

  /* ---------- 面包屑：把路径拆成可点的段 ---------- */
  const crumbs = (() => {
    const p = currentDir || '/'
    const parts = p.split('/').filter(Boolean)
    const out: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }]
    let acc = ''
    for (const part of parts) {
      acc = `${acc}/${part}`
      out.push({ label: part, path: acc })
    }
    return out
  })()

  /* ---------- 未连接：引导去连接 ---------- */
  if (!session || !connected) {
    /*
     * 串口会话走到这里说明它不是 SFTP 会话 —— 串口上跑不了 SFTP，
     * 单独给一句说明，否则用户会以为「连上了但文件面板坏了」。
     */
    const serialOnly = session?.kind === 'serial'
    return (
      <div className="flex h-full flex-col">
        <div className="panel-head">
          <FolderTree size={13} className="shrink-0 text-ink-3" />
          <span className="panel-title">{t('files.ui.title')}</span>
          <span className="flex-1" />
        </div>
        <ExplorerTabs tab={tab} onChange={setTab} />
        {/*
         * 传输记录不依赖会话：没连设备时照样能查上一批文件落在哪儿
         */}
        {tab === 'transfer' && <TransferTab />}
        {tab !== 'transfer' && (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 text-center">
          <FolderOpen size={26} className="text-ink-3/60" />
          <div className="text-xs font-medium text-ink-2">
            {serialOnly ? t('files.ui.explorer.serialTitle') : t('files.ui.explorer.noSessionTitle')}
          </div>
          <div className="text-2xs leading-relaxed text-ink-3">
            {serialOnly
              ? t('files.ui.explorer.serialDesc')
              : t('files.ui.explorer.noSessionDesc')}
          </div>
          <button className="btn btn-primary mt-1 h-7 px-3 text-2xs" onClick={onBrowseSessions}>
            <Terminal size={12} />
            {serialOnly ? t('files.ui.explorer.switchSsh') : t('files.ui.explorer.connectDevice')}
          </button>
        </div>
        )}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/*
       * 头部：与其它 5 个侧栏面板共用 panel-head。
       * 原来这里是「Tab 行 + 工具栏」两行自造头，比 HistoryPanel /
       * CommandPanel 等高出 4px，切面板时内容整体上下跳 —— 现在统一成
       * panel-head(32) + panel-toolbar，剩下的横向空间还给了会话名。
       */}
      <div className="panel-head">
        <FolderTree size={13} className="shrink-0 text-ink-3" />
        <span className="panel-title">{t('files.ui.title')}</span>
        <ShellModeBadge sessionId={sessionId} />
        <span
          className="min-w-0 flex-1 truncate text-right font-mono text-3xs text-ink-3"
          title={session.title}
        >
          {session.title}
        </span>
        {/*
         * 文件操作按钮组只在「工作区 / 文件系统」两栏出现：
         * 「传输」栏里没有当前目录可刷新、可上传，摆着一排点了会作用到
         * 上一个目录的按钮比没有更糟。
         */}
        {tab !== 'transfer' && (
          <>
        <button
          className="btn-icon h-6 w-6"
          title={
            follow
              ? t('files.ui.explorer.followOn')
              : t('files.ui.explorer.followOff')
          }
          onClick={() => void updateSettings({ filesFollowTerminalCwd: !follow })}
        >
          {follow ? (
            <Link2 size={13} className="text-accent" />
          ) : (
            <Link2Off size={13} className="text-ink-3" />
          )}
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={loading ? t('files.ui.refreshing') : t('files.ui.refreshDir')}
          disabled={loading}
          onClick={() => bumpTree()}
        >
          <RefreshCw size={13} className={cn(loading && 'animate-spin')} />
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={
            currentDir
              ? t('files.ui.explorer.uploadToTitle', { dir: currentDir })
              : t('files.ui.explorer.uploadPickTitle')
          }
          onClick={() => void openUpload()}
        >
          <Upload size={13} />
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={
            currentDir
              ? t('files.ui.explorer.uploadFolderToTitle', { dir: currentDir })
              : t('files.ui.explorer.uploadFolderPickTitle')
          }
          onClick={() => void openUploadFolder()}
        >
          <FolderUp size={13} />
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={currentDir ? t('files.ui.explorer.mkdirHereTitle') : t('files.ui.explorer.mkdirNeedDir')}
          disabled={!currentDir}
          onClick={() => {
            if (!currentDir) return
            void call(
              window.api.sftp.mkdir(sessionId!, remoteJoin(currentDir, t('files.ui.mkdirDefaultName'))),
              {
                silent: true
              }
            ).then(() => bumpTree())
          }}
        >
          <Plus size={14} />
        </button>
          </>
        )}
      </div>

      {/*
       * Tab 行：跟命令面板的「全部/收藏/最近」用同一套分段控件外观
       */}
      <ExplorerTabs tab={tab} onChange={setTab} />

      {/*
       * 传输记录贴在文件树旁边而不是只留全屏面板：
       * 用户最常问的是「我刚下的文件跑哪去了」，这一步不该迫使他关掉
       * 文件面板再开一个全屏面板。两者读同一份记录、共用同一套定位按钮。
       */}
      {tab === 'transfer' && <TransferTab />}

      {/*
       * 面包屑：只在「文件系统」Tab 出现 —— 工作区是快捷位置列表，
       * 顶上再放一条路径等于同一信息重复两次
       */}
      {tab === 'fs' && (
        <div className="scroll-thin flex h-7 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-edge px-1.5">
          {crumbs.map((c, i) => (
            <span key={c.path} className="flex shrink-0 items-center gap-0.5">
              {i > 0 && <ChevronRight size={10} className="text-ink-3/50" />}
              <button
                className={cn(
                  'rounded px-1 py-0.5 font-mono text-2xs transition-colors duration-150 hover:bg-hover',
                  i === crumbs.length - 1 ? 'text-ink' : 'text-ink-3'
                )}
                onClick={() => goto(c.path)}
              >
                {c.label}
              </button>
            </span>
          ))}
        </div>
      )}

      {tab === 'workspace' && (
        <div className="shrink-0 border-b border-edge px-1.5 py-1.5">
          <div className="mb-1 px-1 text-3xs font-semibold uppercase tracking-wider text-ink-3/80">
            {t('files.ui.explorer.spotsTitle')}
          </div>
          {WORKSPACE_SPOTS.map((spot) => {
            const path = spot.get(home)
            const active = currentDir === path
            return (
              <button
                key={spot.labelKey}
                className={cn(
                  'flex w-full cursor-default items-center gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors duration-150',
                  active ? 'bg-select text-ink' : 'text-ink-2 hover:bg-hover'
                )}
                onClick={() => goto(path)}
              >
                <span className={active ? 'text-accent' : 'text-ink-3'}>{spot.icon}</span>
                <span className="min-w-0 flex-1 truncate">{t(spot.labelKey)}</span>
                <span className="max-w-[120px] shrink-0 truncate font-mono text-3xs text-ink-3/80">
                  {path}
                </span>
              </button>
            )
          })}
        </div>
      )}

      {/*
       * 目录树：空白处右键也出菜单（目标=当前目录），这样侧栏任何位置都能直接下载整目录
       */}
      {tab === 'fs' && (
        <FileFilterBar
          value={filter}
          onChange={setFilter}
          shown={filteredRows?.length ?? 0}
          total={rows?.length}
        />
      )}
      <div
        ref={scrollRef}
        className={cn(
          // 上下留白交给虚拟器的 paddingStart/End（LIST_PAD），这里不能再加 py-1
          'scroll-thin min-h-0 flex-1 overflow-auto',
          // 传输入口占同一块版面，树留着但收起来：卸载它会连展开状态一起丢
          tab === 'transfer' && 'hidden'
        )}
        onContextMenu={(e) => {
          // 行自己会 stopPropagation，走到这里的都是空白区域
          setMenuTarget(null)
          openMenu(e, null)
        }}
      >
        {loading && rows === null ? (
          <div className="flex items-center justify-center gap-2 py-6 text-2xs text-ink-3">
            <Loader2 size={12} className="animate-spin" />
            {t('files.ui.loading')}
          </div>
        ) : error ? (
          <div className="px-3 py-4 text-2xs leading-relaxed text-ink-3">{error}</div>
        ) : filteredRows && filteredRows.length === 0 ? (
          <div className="flex flex-col items-center gap-1 px-4 py-8 text-center">
            <LayoutGrid size={18} className="text-ink-3/50" />
            <div className="text-2xs text-ink-3">
              {filter ? t('files.ui.filterNoMatch') : t('files.ui.emptyDir')}
            </div>
          </div>
        ) : (
          <div className="relative w-full" style={{ height: vrow.getTotalSize() }}>
            {vrow.getVirtualItems().map((vi) => {
              const row = listRows[vi.index]
              if (!row) return null
              const { file, depth, error: rowError } = row
              const key = rowKey(row)
              const pos = {
                position: 'absolute' as const,
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${vi.start}px)`
              }
            /* 展开失败的行：不渲染成可操作的条目，避免用户对着点却没反应 */
            if (rowError) {
              return (
                <div
                  key={key}
                  data-index={vi.index}
                  ref={vrow.measureElement}
                  className="flex h-6 items-center gap-1 pr-2 text-2xs text-danger"
                  style={{ ...pos, paddingLeft: 6 + depth * 12 }}
                  title={rowError}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {t('files.ui.readRowFailed', { error: rowError })}
                  </span>
                </div>
              )
            }
            const isDir = file.type === 'directory'
            const isOpen = openDirs.has(file.path)
            const isSel = selected === file.path
            /** 展开中：目录已展开但数据还没回来（批量补齐在途） */
            const isPending = isDir && isOpen && !subDirs.has(file.path)
            /** 正在打开编辑器：第一段反馈，0ms 起转 */
            const isOpening =
              openingEditor?.sessionId === sessionId && openingEditor?.path === file.path
            /** 删除/改名/改权限在途：行级锁，防止重复操作 */
            const isBusy = busySet.has(busyPathKey(sessionId ?? '', file.path))
            const rowLocked = isOpening || isBusy
            return (
              <div
                key={key}
                data-index={vi.index}
                data-file-path={file.path}
                ref={(el) => {
                  vrow.measureElement(el)
                  if (el) {
                    rowEls.current.set(key, el)
                    // 键盘导航的目标行刚被虚拟器挂上：此刻补 focus
                    if (pendingFocusRef.current === key) {
                      pendingFocusRef.current = null
                      el.focus()
                    }
                  } else {
                    rowEls.current.delete(key)
                  }
                }}
                onFocus={() => {
                  focusKeyRef.current = key
                }}
                /*
                 * 键盘可达性。
                 * 行原本是无 tabIndex 的 div，Tab 键永远落不到它上面 ——
                 * §5.5 的 focus-visible 约束在文件树上等于摆设，
                 * 而连接列表的行是有 tabIndex + Enter/Delete 的，两处不一致。
                 * tabIndex={0} 让行进入 Tab 序列，Enter 展开/打开、Delete 删除，
                 * 与连接列表保持同一套手感。
                 */
                tabIndex={0}
                className={cn(
                  'file-row-cv group flex h-6 cursor-default items-center gap-1 pr-2 text-xs transition-colors duration-150',
                  'focus-visible:bg-hover focus-visible:outline-none',
                  isSel ? 'bg-select text-ink' : 'text-ink-2 hover:bg-hover',
                  rowLocked && 'opacity-60'
                )}
                style={{ ...pos, paddingLeft: 6 + depth * 12 }}
                onClick={() => setSelected(file.path)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    moveFocus(vi.index, 1)
                    return
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    moveFocus(vi.index, -1)
                    return
                  }
                  if (e.key === 'Home') {
                    e.preventDefault()
                    const first = listRows.findIndex((r) => !r.error)
                    if (first >= 0) focusRowAt(first)
                    return
                  }
                  if (e.key === 'End') {
                    e.preventDefault()
                    for (let i = listRows.length - 1; i >= 0; i -= 1) {
                      if (!listRows[i].error) {
                        focusRowAt(i)
                        break
                      }
                    }
                    return
                  }
                  if (e.key === 'ArrowRight') {
                    e.preventDefault()
                    if (isDir && !isOpen) {
                      if (!rowLocked) toggleDir(file.path)
                    } else if (isDir && isOpen) {
                      moveFocus(vi.index, 1)
                    }
                    return
                  }
                  if (e.key === 'ArrowLeft') {
                    e.preventDefault()
                    if (isDir && isOpen) {
                      if (!rowLocked) toggleDir(file.path)
                    } else {
                      const parent = remoteDirname(file.path)
                      const pIdx = listRows.findIndex((r) => !r.error && r.file.path === parent)
                      if (pIdx >= 0) focusRowAt(pIdx)
                    }
                    return
                  }
                  if (rowLocked) return
                  /*
                   * Enter：目录则展开/收起，文件则打开编辑器。
                   * Delete：走现有确认框（不直接删，远端删除不可撤销）。
                   * 先选中再执行，保证「操作的是焦点这一行」。
                   */
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    setSelected(file.path)
                    if (isDir) toggleDir(file.path)
                    else void openEditor(sessionId, file.path)
                  } else if (e.key === 'Delete') {
                    e.preventDefault()
                    setSelected(file.path)
                    setMenuTarget(file)
                    setPendingDelete(file)
                  }
                }}
                onContextMenu={(e) => {
                  if (rowLocked) {
                    e.preventDefault()
                    return
                  }
                  // 先选中再开菜单：菜单项读的是同一个 target，避免右键后视觉选中不跟手
                  setSelected(file.path)
                  setMenuTarget(file)
                  openMenu(e, file)
                }}
                onDoubleClick={() => {
                  if (rowLocked) return
                  if (isDir) {
                    /*
                     * 双击 = 进入该目录，而进入目录会清空 openDirs（见 goto）。
                     * 旧写法先 setCurrentDir 再 toggleDir：toggle 把路径塞进 openDirs
                     * 之后立刻被 goto/重拉的清空逻辑覆盖不掉，结果回到父级时
                     * 那个目录还固执地保持着展开态。这里只做导航，不碰展开集合。
                     */
                    goto(file.path)
                  } else {
                    void openEditor(sessionId, file.path)
                  }
                }}
                title={`${file.path}${isDir ? '' : ` · ${formatBytes(file.size)}`}`}
              >
                {isPending ? (
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                    <Loader2 size={10} className="animate-spin text-ink-3" />
                  </span>
                ) : isDir ? (
                  <button
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-ink-3 hover:text-ink"
                    disabled={rowLocked}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleDir(file.path)
                    }}
                  >
                    <ChevronRight
                      size={11}
                      className={cn('transition-transform duration-150', isOpen && 'rotate-90')}
                    />
                  </button>
                ) : (
                  <span className="h-4 w-4 shrink-0" />
                )}

                {rowLocked ? (
                  <Loader2 size={13} className="shrink-0 animate-spin text-ink-3" />
                ) : isDir ? (
                  <Folder size={13} className={cn('shrink-0', isSel ? 'text-accent' : 'text-ink-3')} />
                ) : (
                  <FileIcon size={13} className="shrink-0 text-ink-3" />
                )}

                <span className="min-w-0 flex-1 truncate">{file.name}</span>
              </div>
            )
            })}
          </div>
        )}
      </div>

      {/*
       * 底：当前目录 + 上级
       */}
      <div
        className={cn(
          'flex h-7 shrink-0 items-center gap-1 border-t border-edge px-1.5 text-2xs text-ink-3',
          tab === 'transfer' && 'hidden'
        )}
      >
        <span className="min-w-0 flex-1 truncate font-mono" title={currentDir || undefined}>
          {currentDir || t('files.ui.noDirSelected')}
        </span>
        {currentDir && currentDir !== '/' && (
          <button
            className="rounded px-1 py-0.5 transition-colors duration-150 hover:bg-hover hover:text-ink-2"
            onClick={() => goto(remoteDirname(currentDir) || '/')}
          >
            {t('files.ui.parentShort')}
          </button>
        )}
      </div>

      {/*
       * 右键菜单：行 → 该文件/目录；空白 → 当前目录
       */}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.target)} onClose={closeMenu} />
      )}

      <PromptDialog
        open={dialog !== null}
        title={dialog === 'rename' ? t('files.ui.rename') : t('files.ui.newFolder')}
        label={dialog === 'rename' ? t('files.ui.newName') : t('files.ui.folderName')}
        defaultValue={dialog === 'rename' ? (menuTarget?.name ?? '') : ''}
        onCancel={() => setDialog(null)}
        onConfirm={(value) => {
          const kind = dialog
          setDialog(null)
          if (kind === 'rename' && menuTarget) {
            void renameTo(menuTarget, value)
          } else if (kind === 'mkdir') {
            // 同理：文件行要落到它自己的父目录，不能落到 currentDir
            const parent = menuTarget
              ? menuTarget.type === 'directory'
                ? menuTarget.path
                : remoteDirname(menuTarget.path)
              : currentDir
            if (parent) void mkdirAt(parent, value)
          }
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('files.ui.deleteRemote.title')}
        danger
        confirmText={t('files.ui.delete')}
        message={
          pendingDelete ? (
            <>
              {t('files.ui.deleteRemote.prefix')}
              {pendingDelete.type === 'directory'
                ? t('files.ui.deleteRemote.kindDir')
                : t('files.ui.deleteRemote.kindFile')}
              <span className="font-medium text-ink">「{pendingDelete.name}」</span>
              {t('files.ui.deleteRemote.suffix')}
              <div className="mt-2 selectable break-all font-mono text-2xs text-ink-3">
                {pendingDelete.path}
              </div>
              {pendingDelete.type === 'directory' && (
                <div className="mt-1 text-2xs text-danger">{t('files.ui.deleteRemote.dirWarn')}</div>
              )}
            </>
          ) : (
            ''
          )
        }
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete
          setPendingDelete(null)
          if (target) void removeAt(target)
        }}
      />

      {/*
       * 上传目标目录（选完目录才弹本地文件选择框）
       */}
      <UploadTargetDialog {...uploadTarget.dialogProps} />
    </div>
  )
}

/** Tab 行：工作区 / 文件系统。
 *
 * 用与命令面板「全部 / 收藏 / 最近」完全一致的分段控件外观（bg-raised 外壳 +
 * 选中项白底微投影），而不是自造的「下划线 Tab」。理由：侧栏 6 个面板里只有
 * 这里用下划线，切面板时视觉语言不统一；分段控件还能让「当前在哪一栏」在
 * 280px 宽度下更清楚。 */
function ExplorerTabs({
  tab,
  onChange
}: {
  tab: ExplorerTabKey
  onChange: (t: ExplorerTabKey) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const items: Array<{ key: ExplorerTabKey; label: string }> = [
    { key: 'workspace', label: t('files.ui.explorer.tabWorkspace') },
    { key: 'fs', label: t('files.ui.explorer.tabFs') },
    { key: 'transfer', label: t('files.ui.explorer.tabTransfer') }
  ]
  return (
    <div className="flex shrink-0 items-center gap-1 px-2 pb-1.5 pt-1.5">
      <div className="flex items-center gap-0.5 rounded-md bg-raised p-0.5">
        {items.map((it) => {
          const on = tab === it.key
          return (
            <button
              key={it.key}
              className={cn(
                'flex h-6 items-center whitespace-nowrap rounded px-2 text-2xs transition-colors duration-150',
                on
                  ? 'bg-app font-medium text-ink shadow-[0_1px_2px_rgb(0_0_0/0.06)]'
                  : 'text-ink-3 hover:text-ink-2'
              )}
              onClick={() => onChange(it.key)}
            >
              {it.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}
