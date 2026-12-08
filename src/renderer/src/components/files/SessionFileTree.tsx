import type * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { loadDir, peekDir } from '@/lib/dirCache'
import { requestDirs } from '@/lib/dirLoader'
import {
  ChevronRight,
  Columns2,
  Download,
  FileText,
  Folder,
  FolderPlus,
  FolderUp,
  Link2,
  Loader2,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import { busyPathKey, useSftpStore } from '@/stores/sftpStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { cn, formatBytes, parseOctalMode, remoteDirname, remoteJoin } from '@/lib/utils'
import { normalizeRemoteDir } from '@/lib/uploadDir'
import { ShellModeBadge } from './ShellModeBadge'
import { UploadTargetDialog } from './UploadTargetDialog'
import { useUploadTarget } from './useUploadTarget'
import { useI18n } from '@/i18n'
import { FileFilterBar } from './FileFilterBar'
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  useContextMenu,
  type MenuEntry
} from '@/components/ui'

/**
 * 终端左侧的会话文件树（连接会话后自动打开，可折叠）。
 * - 根为 `/`，自动展开到远端 home（可从 home 逐级往上浏览）
 * - 目录懒加载：点开箭头才拉取子目录
 * - 顶部路径栏显示当前目录（默认 home）
 * - 双击：目录展开/收起并让终端同步 cd 到该目录，文件打开远程编辑器
 * - 右键：编辑 / 上传到此处 / 新建文件夹 / 下载 / 重命名 / 权限 / 删除
 * - 刷新机制：操作后 bump 全局 treeVersion，各级目录重新拉取（展开结构保留）
 * - 虚拟化：递归层级拍平成一维行数组后虚拟滚动。旧实现靠 LIMIT=300 截断 +「展开全部」
 *   换流畅度，node_modules / /proc 点开全部后照样卡死；拍平后 DOM 只有视口内几十行。
 */

/** 由 home 路径推导需要自动展开的目录链：/home/share → ['/home', '/home/share'] */
function expandChain(home: string): string[] {
  const parts = home.split('/').filter(Boolean)
  const chain: string[] = []
  let current = ''
  for (const p of parts) {
    current = `${current}/${p}`
    chain.push(current)
  }
  return chain
}

/** 单引号转义，供 shell 安全使用：a'b → 'a'\''b' */
function shellQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`
}

/**
 * 路径含控制字符（如 ^C、回车、ESC）时不能发给终端：
 * 这些字符会先被终端行规程 / readline 解释，单引号挡不住，恶意文件名可借此执行命令
 */
function isUnsafeForTerminal(p: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x1f\x7f]/.test(p)
}

/** 虚拟列表的行高估值（实际由 measureElement 实测，估值只影响首帧滚动条长度） */
const ROW_EST = 24
/** 列表上下留白：原来是滚动容器的 py-1，交给虚拟器算 scrollToIndex 才不会差 4px */
const LIST_PAD = 4

/**
 * 拍平后的行：文件/目录 | 未加载占位 | 读取失败 | 后台同步提示 | 过滤无匹配
 * 非 file 行不可聚焦，方向键导航会跳过它们。
 */
type FlatRow =
  | { kind: 'file'; file: RemoteFile; depth: number }
  | { kind: 'loading'; dir: string; depth: number }
  | { kind: 'error'; dir: string; depth: number; message: string }
  | { kind: 'syncing'; dir: string; depth: number }
  | { kind: 'noMatch' }

/** 虚拟行 key：占位/失败/同步行与目录行同 path，必须区分（\0 不可能出现在路径里） */
function rowKey(row: FlatRow): string {
  switch (row.kind) {
    case 'file':
      return row.file.path
    case 'noMatch':
      return '\u0000noMatch'
    default:
      return `${row.dir}\u0000${row.kind}`
  }
}

/**
 * 虚拟化会卸载视口外的行。焦点行被滚出去卸载后 DOM 焦点会掉回 body，
 * 方向键/Enter/Delete 全部失效；而且行内挂着右键菜单与重命名/删除确认框，
 * 卸载会把打开的对话框一起带走。所以焦点行无论在不在视口都额外渲染。
 */
function keepFocused(base: number[], idx: number): number[] {
  if (idx < 0 || base.includes(idx)) return base
  return [...base, idx].sort((a, b) => a - b)
}

/** 按名字过滤；已展开的目录即使名字不匹配也保留，否则它下面已加载的匹配项会一起消失 */
function filterFiles(files: RemoteFile[], needle: string, openDirs: Set<string>): RemoteFile[] {
  if (!needle) return files
  return files.filter(
    (f) =>
      f.name.toLowerCase().includes(needle) || (f.type === 'directory' && openDirs.has(f.path))
  )
}

export function SessionFileTree({
  sessionId,
  title,
  onClose,
  onOpenTransfer
}: {
  sessionId: string
  title: string
  onClose: () => void
  onOpenTransfer: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const version = useSftpStore((s) => s.treeVersion)
  const bumpTree = useSftpStore((s) => s.bumpTree)
  const syncMode = useSftpStore((s) => s.syncMode)
  const openEditor = useSftpStore((s) => s.openEditor)
  const downloadTo = useSftpStore((s) => s.downloadTo)
  /** 所属会话的连接状态：连接中不发 SFTP 请求，就绪后自动加载 */
  const sessionStatus = useSessionStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.status ?? 'disconnected'
  )

  /*
   * 树一挂载就对齐一次通道模式：降级事件可能发生在这棵树打开之前
   * （比如用户先上传过一个文件），只靠订阅会一直不显示角标。
   */
  useEffect(() => {
    if (sessionStatus === 'connected') void syncMode(sessionId)
  }, [sessionId, sessionStatus, syncMode])

  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<RemoteFile | null>(null)
  const [filter, setFilter] = useState('')
  /** 手动重试计数（失败后点「重试」触发） */
  const [attempt, setAttempt] = useState(0)
  /** 正在读目录的层级数：>0 时工具栏的刷新图标转起来（点击有反馈） */
  const [loadingLevels, setLoadingLevels] = useState(0)
  /** 当前目录（顶部路径栏显示；双击目录时更新并同步终端 cd） */
  const [currentDir, setCurrentDir] = useState<string | null>(null)

  /* ---------- 拍平后的树状态：原来分散在每个 TreeLevel 里，现在统一收在这一层 ---------- */
  const [openDirs, setOpenDirs] = useState<Set<string>>(() => new Set())
  const [dirFiles, setDirFiles] = useState<Map<string, RemoteFile[]>>(() => new Map())
  const [dirErrors, setDirErrors] = useState<Map<string, string>>(() => new Map())
  /** 有缓存、后台静默刷新中的目录（只在其子项末尾挂一行「同步中」） */
  const [syncingDirs, setSyncingDirs] = useState<Set<string>>(() => new Set())
  /** 键盘焦点行（按 path 记，行数组变化后索引会漂，path 不会） */
  const [focusPath, setFocusPath] = useState<string | null>(null)

  /** 每个目录上次加载对应的 treeVersion：version 前进 = 写操作后强制绕过缓存 */
  const loadedVerRef = useRef(new Map<string, number>())
  /** 会话/重试代际：旧代请求晚返回时直接丢弃，不覆盖新会话的树 */
  const genRef = useRef(0)
  const dirFilesRef = useRef(dirFiles)
  dirFilesRef.current = dirFiles
  const scrollRef = useRef<HTMLDivElement>(null)

  // 初始化：根为 /，取 home 用于自动展开到主目录。
  // 只有会话 connected 后才发起请求（修复「连接瞬间打开文件树」的竞态失败）
  useEffect(() => {
    if (sessionStatus !== 'connected') return
    let cancelled = false
    genRef.current += 1
    loadedVerRef.current.clear()
    setError(null)
    setReady(false)
    setSelected(null)
    setFocusPath(null)
    setOpenDirs(new Set())
    setDirFiles(new Map())
    setDirErrors(new Map())
    setSyncingDirs(new Set())
    void window.api.sftp.home(sessionId).then((res) => {
      if (cancelled) return
      if (res.ok) {
        setOpenDirs(new Set(expandChain(res.data)))
        // home 取不到时不要假装当前目录是 '/'：那会让上传默认目标变成根目录
        setCurrentDir(normalizeRemoteDir(res.data))
      } else {
        setError(res.error)
      }
      setReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [sessionId, sessionStatus, attempt])

  /** 层级上报的加载状态：计数而不是布尔，多层并发时不会被先返回的那层清掉 */
  const bumpBusy = useCallback((busy: boolean): void => {
    setLoadingLevels((n) => Math.max(0, n + (busy ? 1 : -1)))
  }, [])

  const setSyncing = useCallback((dir: string, on: boolean): void => {
    setSyncingDirs((prev) => {
      if (prev.has(dir) === on) return prev
      const next = new Set(prev)
      if (on) next.add(dir)
      else next.delete(dir)
      return next
    })
  }, [])

  /** 真正发请求；busy 计数无论代际都要回落，否则旧代请求会让刷新图标永远转 */
  const fetchDir = useCallback(
    (dir: string, force: boolean): void => {
      const gen = genRef.current
      bumpBusy(true)
      setSyncing(dir, true)
      void loadDir(
        sessionId,
        dir,
        /*
         * 走合批器而不是直接 list：一次刷新会把「根 + 所有已展开层级」
         * 同时点着，requestDirs 在同一帧内把它们压成一条 listMany。
         */
        () => requestDirs(sessionId, [dir]).then((r) => r.dirs[dir] ?? null),
        force
      )
        .then((list) => {
          if (gen !== genRef.current) return
          if (list) {
            setDirFiles((m) => new Map(m).set(dir, list))
            setDirErrors((m) => {
              if (!m.has(dir)) return m
              const next = new Map(m)
              next.delete(dir)
              return next
            })
          } else if (!dirFilesRef.current.has(dir)) {
            // 无缓存又没拿到：给失败行 + 重试，别让骨架屏永远转下去
            setDirErrors((m) => new Map(m).set(dir, ''))
          }
        })
        .catch((e: unknown) => {
          if (gen !== genRef.current) return
          if (!dirFilesRef.current.has(dir)) {
            setDirErrors((m) => new Map(m).set(dir, e instanceof Error ? e.message : String(e)))
          }
        })
        .finally(() => {
          bumpBusy(false)
          if (gen === genRef.current) setSyncing(dir, false)
        })
    },
    [sessionId, bumpBusy, setSyncing]
  )

  /** 需要加载的目录：根 + 祖先链全部展开的已展开目录（被折叠祖先挡住的不拉） */
  const neededDirs = useMemo(() => {
    const out = ['/']
    for (const p of openDirs) {
      let ok = true
      for (let d = remoteDirname(p); d !== '/' && d !== ''; d = remoteDirname(d)) {
        if (!openDirs.has(d)) {
          ok = false
          break
        }
      }
      if (ok) out.push(p)
    }
    return out
  }, [openDirs])

  useEffect(() => {
    if (!ready || error) return
    for (const dir of neededDirs) {
      const prev = loadedVerRef.current.get(dir)
      if (prev === version) continue
      /*
       * 首次展开吃缓存；已加载过而 version 前进 = 写操作后的强制刷新，必须无视新鲜期
       * （否则刚展开的目录点刷新什么都不做，用户看到的就是「按钮按不下去」）。
       */
      const force = prev !== undefined
      loadedVerRef.current.set(dir, version)
      const { cached, fresh } = peekDir(sessionId, dir)
      if (cached) {
        setDirFiles((m) => new Map(m).set(dir, cached.files))
        if (fresh && !force) continue
      }
      fetchDir(dir, force)
    }
  }, [ready, error, sessionId, version, neededDirs, fetchDir])

  const toggleDir = useCallback((p: string): void => {
    setOpenDirs((prev) => {
      const next = new Set(prev)
      if (next.has(p)) {
        next.delete(p)
        // 与旧实现「折叠即卸载层级」一致：再展开按首次展开处理（吃缓存，不强刷）
        loadedVerRef.current.delete(p)
      } else next.add(p)
      return next
    })
  }, [])

  const retryDir = useCallback(
    (dir: string): void => {
      setDirErrors((m) => {
        const next = new Map(m)
        next.delete(dir)
        return next
      })
      loadedVerRef.current.set(dir, version)
      fetchDir(dir, true)
    },
    [version, fetchDir]
  )

  /* ---------- 拍平 ---------- */
  const filterNeedle = filter.trim().toLowerCase()
  const { rows, rootCount } = useMemo(() => {
    const out: FlatRow[] = []
    let rootShown = 0
    const walk = (dir: string, depth: number): void => {
      const files = dirFiles.get(dir)
      if (!files) {
        const err = dirErrors.get(dir)
        if (err !== undefined) out.push({ kind: 'error', dir, depth, message: err })
        else out.push({ kind: 'loading', dir, depth })
        return
      }
      const shown = filterFiles(files, filterNeedle, openDirs)
      if (depth === 0) rootShown = shown.length
      for (const f of shown) {
        out.push({ kind: 'file', file: f, depth })
        if (f.type === 'directory' && openDirs.has(f.path)) walk(f.path, depth + 1)
      }
      if (syncingDirs.has(dir)) out.push({ kind: 'syncing', dir, depth })
    }
    walk('/', 0)
    if (filterNeedle && dirFiles.has('/') && rootShown === 0) out.push({ kind: 'noMatch' })
    return { rows: out, rootCount: rootShown }
  }, [dirFiles, dirErrors, syncingDirs, openDirs, filterNeedle])

  const filterCount = filterNeedle ? rootCount : null

  const focusIdx = useMemo(
    () =>
      focusPath === null
        ? -1
        : rows.findIndex((r) => r.kind === 'file' && r.file.path === focusPath),
    [rows, focusPath]
  )
  const focusIdxRef = useRef(focusIdx)
  focusIdxRef.current = focusIdx

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_EST,
    getItemKey: (i) => rowKey(rows[i]),
    overscan: 12,
    paddingStart: LIST_PAD,
    paddingEnd: LIST_PAD,
    rangeExtractor: (range) => keepFocused(defaultRangeExtractor(range), focusIdxRef.current)
  })

  /**
   * 键盘移焦：先让焦点行进入渲染集合（keepFocused 兜底），滚到可见，
   * 再在下一帧把 DOM 焦点交给该行。按 path 二次校验，防止这一帧里行数组变了焦点落错行。
   */
  const focusRow = useCallback(
    (idx: number): void => {
      const row = rows[idx]
      if (!row || row.kind !== 'file') return
      const path = row.file.path
      setFocusPath(path)
      setSelected(row.file)
      virtualizer.scrollToIndex(idx, { align: 'auto' })
      requestAnimationFrame(() => {
        const el = scrollRef.current?.querySelector<HTMLElement>(`[data-row-index="${idx}"]`)
        if (el && el.dataset.path === path) el.focus({ preventScroll: true })
      })
    },
    [rows, virtualizer]
  )

  const navigate = useCallback(
    (idx: number, key: string): void => {
      const row = rows[idx]
      if (!row || row.kind !== 'file') return
      const step = (dir: 1 | -1): void => {
        for (let i = idx + dir; i >= 0 && i < rows.length; i += dir) {
          if (rows[i].kind === 'file') {
            focusRow(i)
            return
          }
        }
      }
      const isDir = row.file.type === 'directory'
      const open = isDir && openDirs.has(row.file.path)
      if (key === 'ArrowDown') step(1)
      else if (key === 'ArrowUp') step(-1)
      else if (key === 'ArrowRight') {
        if (isDir && !open) toggleDir(row.file.path)
        else if (open) step(1)
      } else if (key === 'ArrowLeft') {
        if (open) toggleDir(row.file.path)
        else {
          const parent = remoteDirname(row.file.path)
          const pIdx = rows.findIndex((r) => r.kind === 'file' && r.file.path === parent)
          if (pIdx >= 0) focusRow(pIdx)
        }
      }
    },
    [rows, openDirs, toggleDir, focusRow]
  )

  const onFocusRow = useCallback((f: RemoteFile): void => {
    setFocusPath(f.path)
  }, [])

  /** 刷新：未就绪/出错时重跑初始化，否则整体重列目录 */
  const refresh = (): void => {
    if (error || !ready) setAttempt((n) => n + 1)
    else bumpTree()
  }

  /**
   * 上传：先确认目标目录，再弹系统的本地文件选择框。
   *
   * 「确认目标目录」这套状态机与文件侧栏共用 useUploadTarget，
   * 真正的传输链路在 sftpStore.uploadFileDialog。
   */
  const uploadTarget = useUploadTarget(sessionId, bumpTree)
  const selectedDir = (): string | undefined =>
    selected?.type === 'directory' ? selected.path : (currentDir ?? undefined)

  const beginUpload = (preferred?: string): Promise<void> =>
    uploadTarget.request(
      preferred ?? selectedDir(),
      preferred ? t('files.ui.explorer.targetFromSelection', { dir: preferred }) : undefined
    )

  const handleUpload = (): void => {
    void beginUpload()
  }

  /** 上传文件夹：先确认远端目标目录（可逐级进子目录），再选本地文件夹 */
  const handleUploadFolder = async (): Promise<void> => {
    const dir = selectedDir()
    await uploadTarget.request(
      dir,
      dir
        ? t('files.ui.explorer.targetFromSelection', { dir })
        : t('files.ui.explorer.pickFolderHint'),
      'folder'
    )
  }

  /** 双击目录：更新路径栏，并让终端 cd 过去 */
  const enterDir = (dir: string): void => {
    setCurrentDir(dir)
    if (isUnsafeForTerminal(dir)) {
      useToastStore.getState().push({
        kind: 'error',
        title: t('files.ui.tree.cdBlocked'),
        detail: t('files.ui.tree.cdBlockedDetail')
      })
      return
    }
    void call(window.api.session.write(sessionId, `cd ${shellQuote(dir)}\r`), {
      errorTitle: t('files.ui.tree.cdFailed')
    })
  }

  const handleDownload = (): void => {
    if (!selected) return
    void downloadTo(sessionId, [selected.path])
  }

  const openFile = (f: RemoteFile): void => {
    void openEditor(sessionId, f.path)
  }
  const uploadTo = (dir: string): void => {
    void beginUpload(dir)
  }

  const renderRow = (row: FlatRow, idx: number): React.JSX.Element => {
    switch (row.kind) {
      case 'file':
        return (
          <TreeRow
            file={row.file}
            depth={row.depth}
            index={idx}
            expanded={openDirs.has(row.file.path)}
            selected={selected?.path === row.file.path}
            sessionId={sessionId}
            onToggle={toggleDir}
            onSelect={setSelected}
            onFocusRow={onFocusRow}
            onNavigate={navigate}
            onOpenFile={openFile}
            onEnterDir={enterDir}
            onRefresh={bumpTree}
            onUploadTo={uploadTo}
          />
        )
      case 'loading':
        /*
         * 无缓存时的占位：几行灰色骨架条，既提示正在加载，又提前占住高度，
         * 数据到达后不会整块跳动。
         */
        return (
          <div style={{ paddingLeft: 10 + row.depth * 12 }}>
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-1.5 py-0.5 pr-2">
                <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-sm bg-edge-soft" />
                <span
                  className="h-2 animate-pulse rounded-sm bg-edge-soft"
                  style={{ width: 60 + i * 22, animationDelay: `${i * 120}ms` }}
                />
              </div>
            ))}
            <div className="flex items-center gap-1 pl-0.5 pt-0.5 text-3xs text-ink-3">
              <Loader2 size={9} className="animate-spin" />
              {t('files.ui.reading')}
            </div>
          </div>
        )
      case 'error':
        return (
          <div
            className="flex items-center gap-1.5 py-0.5 pr-2 text-3xs text-ink-3"
            style={{ paddingLeft: 10 + row.depth * 12 }}
          >
            {row.message && (
              <span className="min-w-0 flex-1 truncate" title={row.message}>
                {row.message}
              </span>
            )}
            <button
              className="flex shrink-0 items-center gap-1 rounded-sm border border-edge px-1.5 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
              onClick={(e) => {
                e.stopPropagation()
                retryDir(row.dir)
              }}
            >
              <RefreshCw size={9} />
              {t('files.ui.retry')}
            </button>
          </div>
        )
      case 'syncing':
        return (
          <div
            className="flex items-center gap-1 py-0.5 text-3xs text-ink-3/70"
            style={{ paddingLeft: 10 + row.depth * 12 }}
          >
            <Loader2 size={8} className="animate-spin" />
            {t('files.ui.syncing')}
          </div>
        )
      case 'noMatch':
        return (
          <div className="px-3 py-4 text-center text-2xs text-ink-3">
            {t('files.ui.filterNoMatch')}
          </div>
        )
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-edge-soft pl-2 pr-1">
        <span className="shrink-0 text-2xs font-semibold text-ink-2">{t('files.ui.title')}</span>
        <ShellModeBadge sessionId={sessionId} />
        <span className="min-w-0 flex-1 truncate pl-1 text-2xs text-ink-3" title={title}>
          {title}
        </span>
        <button
          className="btn-icon h-6 w-6"
          title={
            selected?.type === 'directory'
              ? t('files.ui.tree.uploadFileTo', { name: selected.name })
              : t('files.ui.explorer.uploadPickTitle')
          }
          onClick={handleUpload}
        >
          <Upload size={12} />
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={
            selected?.type === 'directory'
              ? t('files.ui.tree.uploadFolderTo', { name: selected.name })
              : t('files.ui.explorer.uploadFolderPickTitle')
          }
          onClick={() => void handleUploadFolder()}
        >
          <FolderUp size={12} />
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={
            selected
              ? t('files.ui.tree.downloadItem', { name: selected.name })
              : t('files.ui.tree.selectFirst')
          }
          disabled={!selected}
          onClick={handleDownload}
        >
          <Download size={12} />
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={loadingLevels > 0 ? t('files.ui.refreshing') : t('files.ui.refresh')}
          disabled={loadingLevels > 0}
          onClick={refresh}
        >
          <RefreshCw size={12} className={cn(loadingLevels > 0 && 'animate-spin')} />
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={t('files.ui.tree.dualPaneTitle')}
          onClick={onOpenTransfer}
        >
          <Columns2 size={12} />
        </button>
        <button className="btn-icon h-6 w-6" title={t('files.ui.tree.closePanel')} onClick={onClose}>
          <X size={12} />
        </button>
      </div>

      <FileFilterBar value={filter} onChange={setFilter} shown={filterCount ?? 0} />

      <div
        className="flex h-6 shrink-0 items-center gap-1 border-b border-edge-soft px-2 text-ink-3"
        title={currentDir ?? ''}
      >
        <Folder size={11} className="shrink-0 text-accent/70" />
        {/*
         * rtl + bdi：路径过长时省略号出现在左侧，保留末级目录可见
         */}
        <span className="selectable min-w-0 flex-1 truncate text-left font-mono text-3xs" dir="rtl">
          <bdi>{currentDir ?? '—'}</bdi>
        </span>
      </div>

      <div
        ref={scrollRef}
        className="scroll-thin min-h-0 flex-1 overflow-auto"
        onClick={() => setSelected(null)}
      >
        {sessionStatus === 'connecting' ? (
          <div className="flex items-center justify-center gap-2 py-6 text-2xs text-ink-3">
            <Loader2 size={12} className="animate-spin" />
            {t('files.ui.tree.waitingConnect')}
          </div>
        ) : sessionStatus === 'error' || sessionStatus === 'disconnected' ? (
          <div className="px-3 py-4 text-2xs leading-relaxed text-ink-3">
            {sessionStatus === 'error'
              ? t('files.ui.tree.sessionFailed')
              : t('files.ui.tree.sessionDisconnected')}
            <div className="mt-1 text-ink-3/70">{t('files.ui.tree.reconnectHint')}</div>
          </div>
        ) : error ? (
          <div className="flex flex-col items-start gap-2 px-3 py-4">
            <div className="text-2xs leading-relaxed text-ink-3">{error}</div>
            <button
              className="flex items-center gap-1 rounded-sm border border-edge px-2 py-1 text-2xs text-ink-2 transition-colors hover:bg-hover hover:text-ink"
              onClick={() => setAttempt((n) => n + 1)}
            >
              <RefreshCw size={11} />
              {t('files.ui.retry')}
            </button>
          </div>
        ) : ready ? (
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((v) => (
              <div
                key={v.key}
                ref={virtualizer.measureElement}
                data-index={v.index}
                className="absolute left-0 top-0 w-full"
                style={{ transform: `translateY(${v.start}px)` }}
              >
                {renderRow(rows[v.index], v.index)}
              </div>
            ))}
          </div>
        ) : (
          <div className="flex items-center justify-center gap-2 py-6 text-2xs text-ink-3">
            <Loader2 size={12} className="animate-spin" />
            {t('files.ui.loading')}
          </div>
        )}
      </div>

      {/*
       * 上传目标目录确认（选完目录才弹本地文件选择框）
       */}
      <UploadTargetDialog {...uploadTarget.dialogProps} />
    </div>
  )
}

/* ------------------------------------------------------------------ *
 *  单行（含右键菜单与行内对话框）
 * ------------------------------------------------------------------ */

function TreeRow({
  file,
  depth,
  index,
  expanded,
  selected,
  sessionId,
  onToggle,
  onSelect,
  onFocusRow,
  onNavigate,
  onOpenFile,
  onEnterDir,
  onRefresh,
  onUploadTo
}: {
  file: RemoteFile
  depth: number
  /** 在拍平行数组里的位置：键盘导航与移焦按它找行 */
  index: number
  expanded: boolean
  selected: boolean
  sessionId: string
  onToggle: (path: string) => void
  onSelect: (f: RemoteFile) => void
  onFocusRow: (f: RemoteFile) => void
  onNavigate: (index: number, key: string) => void
  onOpenFile: (f: RemoteFile) => void
  onEnterDir: (dir: string) => void
  onRefresh: () => void
  onUploadTo: (dir: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { menu, openMenu, closeMenu } = useContextMenu<string>()
  // 上传执行链路统一在 store 里，这一层只负责「点了 → 刷新这级目录」
  const downloadTo = useSftpStore((s) => s.downloadTo)
  const uploadFolder = useSftpStore((s) => s.uploadFolder)
  const openingEditor = useSftpStore((s) => s.openingEditor)
  const isBusy = useSftpStore((s) => s.busyPaths.includes(busyPathKey(sessionId, file.path)))
  const setPathBusy = useSftpStore((s) => s.setPathBusy)
  const [dialog, setDialog] = useState<null | 'mkdir' | 'rename' | 'chmod'>(null)
  const [pendingDelete, setPendingDelete] = useState(false)

  const isDir = file.type === 'directory'
  const isOpening =
    openingEditor?.sessionId === sessionId && openingEditor?.path === file.path
  const rowLocked = isBusy || isOpening
  const toggle = (): void => onToggle(file.path)

  /* ---------- 操作 ---------- */

  const mkdirAt = async (value: string): Promise<void> => {
    const done = await call(window.api.sftp.mkdir(sessionId, remoteJoin(file.path, value)), {
      errorTitle: t('files.ui.err.mkdir')
    })
    if (done !== null) onRefresh()
  }

  const renameTo = async (value: string): Promise<void> => {
    if (isBusy) return
    setPathBusy(sessionId, file.path, true)
    try {
      const done = await call(
        window.api.sftp.rename(sessionId, file.path, remoteJoin(remoteDirname(file.path), value)),
        { errorTitle: t('files.ui.err.rename') }
      )
      if (done !== null) onRefresh()
    } finally {
      setPathBusy(sessionId, file.path, false)
    }
  }

  const chmodTo = async (value: string): Promise<void> => {
    if (isBusy) return
    const mode = parseOctalMode(value)
    // 解析失败要出声：静默 return 会让人以为权限已经改了
    if (mode === null) {
      useToastStore.getState().push({ kind: 'warning', title: t('files.ui.chmodInvalid') })
      return
    }
    setPathBusy(sessionId, file.path, true)
    try {
      const done = await call(window.api.sftp.chmod(sessionId, file.path, mode), {
        errorTitle: t('files.ui.err.chmod')
      })
      if (done !== null) {
        useToastStore
          .getState()
          .push({ kind: 'success', title: t('files.ui.chmodUpdated', { mode: value }) })
        onRefresh()
      }
    } finally {
      setPathBusy(sessionId, file.path, false)
    }
  }

  const removeThis = async (): Promise<void> => {
    if (isBusy) return
    setPathBusy(sessionId, file.path, true)
    try {
      const done = await call(window.api.sftp.remove(sessionId, file.path), {
        errorTitle: t('files.ui.err.delete')
      })
      if (done !== null) {
        useToastStore
          .getState()
          .push({ kind: 'success', title: t('files.ui.toast.deletedItem', { name: file.name }) })
        onRefresh()
      }
    } finally {
      setPathBusy(sessionId, file.path, false)
    }
  }

  const uploadHere = (): void => {
    onUploadTo(isDir ? file.path : remoteDirname(file.path))
  }

  /** 上传文件夹到本行的落点（目录本身 / 文件所在目录） */
  const uploadFolderHere = async (): Promise<void> => {
    const res = await uploadFolder(sessionId, isDir ? file.path : remoteDirname(file.path))
    if (res) onRefresh()
  }

  const downloadHere = async (): Promise<void> => {
    await downloadTo(sessionId, [file.path])
  }

  /**
   * 行级键盘：只处理落在行本身上的按键（e.target === currentTarget），
   * 行内按钮、冒泡上来的对话框输入框回车都不接；IME 组合态也放过。
   */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return
    switch (e.key) {
      case 'ArrowUp':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowRight':
        e.preventDefault()
        onNavigate(index, e.key)
        return
      case 'Enter':
        e.preventDefault()
        if (rowLocked) return
        onSelect(file)
        if (isDir) toggle()
        else onOpenFile(file)
        return
      case 'Delete':
        e.preventDefault()
        if (!rowLocked) setPendingDelete(true)
        return
    }
  }

  const menuItems = (): MenuEntry[] => [
    ...(isDir
      ? [
          { label: expanded ? t('files.ui.tree.collapse') : t('files.ui.tree.expand'), onClick: toggle },
          { label: t('files.ui.tree.cdHere'), onClick: () => onEnterDir(file.path) },
          {
            label: t('files.ui.explorer.uploadFileHere'),
            icon: <Upload size={12} />,
            onClick: () => uploadHere()
          },
          {
            label: t('files.ui.explorer.uploadFolderHere'),
            icon: <FolderUp size={12} />,
            onClick: () => void uploadFolderHere()
          },
          {
            label: t('files.ui.newFolder'),
            icon: <FolderPlus size={12} />,
            onClick: () => setDialog('mkdir')
          }
        ]
      : [
          {
            label: t('files.ui.edit'),
            icon: <Pencil size={12} />,
            disabled: rowLocked,
            onClick: () => onOpenFile(file)
          },
          {
            label: t('files.ui.openWithLocal'),
            icon: <FileText size={12} />,
            disabled: rowLocked,
            onClick: () => {
              void call(window.api.sftp.openWithLocal(sessionId, file.path), {
                errorTitle: t('files.ui.openWithLocal')
              })
            }
          }
        ]),
    {
      label: isDir ? t('files.ui.explorer.downloadDir') : t('files.ui.explorer.download'),
      icon: <Download size={12} />,
      onClick: () => void downloadHere()
    },
    { label: t('files.ui.rename'), disabled: rowLocked, onClick: () => setDialog('rename') },
    {
      label: t('files.ui.chmod'),
      icon: <ShieldCheck size={12} />,
      disabled: rowLocked,
      onClick: () => setDialog('chmod')
    },
    {
      label: t('files.ui.delete'),
      icon: <Trash2 size={12} />,
      danger: true,
      separatorBefore: true,
      disabled: rowLocked,
      onClick: () => setPendingDelete(true)
    }
  ]

  return (
    <>
      <div
        tabIndex={0}
        data-row-index={index}
        data-path={file.path}
        className={cn(
          'density-file-row flex cursor-default items-center gap-1.5 rounded-sm py-[2px] pr-1.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-accent/50',
          selected ? 'bg-accent/15 text-ink' : 'text-ink-2 hover:bg-hover/60',
          rowLocked && 'opacity-60'
        )}
        style={{ paddingLeft: 6 + depth * 12 }}
        onFocus={(e) => {
          if (e.target === e.currentTarget) onFocusRow(file)
        }}
        onKeyDown={onKeyDown}
        onClick={(e) => {
          e.stopPropagation()
          onSelect(file)
        }}
        onDoubleClick={() => {
          if (rowLocked) return
          if (isDir) {
            toggle()
            onEnterDir(file.path)
          } else onOpenFile(file)
        }}
        onContextMenu={(e) => {
          if (rowLocked) {
            e.preventDefault()
            return
          }
          // 右键也记为焦点行：菜单/对话框挂在本行里，滚出视口时不能被虚拟器卸载
          onFocusRow(file)
          openMenu(e, file.path)
        }}
        title={file.path}
      >
        {isDir ? (
          <button
            tabIndex={-1}
            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-ink-3"
            disabled={rowLocked}
            onClick={(e) => {
              e.stopPropagation()
              toggle()
            }}
          >
            <ChevronRight size={11} className={cn('chev-rot shrink-0', expanded && 'rotate-90')} />
          </button>
        ) : (
          <span className="w-3.5 shrink-0" />
        )}

        {rowLocked ? (
          <Loader2 size={12} className="shrink-0 animate-spin text-ink-3" />
        ) : isDir ? (
          <Folder size={12} className="shrink-0 text-accent/80" />
        ) : file.isLink ? (
          <Link2 size={12} className="shrink-0 text-warning/80" />
        ) : (
          <FileText size={12} className="shrink-0 text-ink-3" />
        )}

        <span className="min-w-0 flex-1 truncate">{file.name}</span>

        {!isDir && (
          <span className="shrink-0 font-mono text-3xs text-ink-3/70">
            {formatBytes(file.size)}
          </span>
        )}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={closeMenu} />}

      <PromptDialog
        open={dialog !== null}
        title={
          dialog === 'rename'
            ? t('files.ui.rename')
            : dialog === 'chmod'
              ? t('files.ui.chmod')
              : t('files.ui.newFolder')
        }
        label={
          dialog === 'chmod'
            ? t('files.ui.chmodPrompt')
            : dialog === 'rename'
              ? t('files.ui.newName')
              : t('files.ui.folderName')
        }
        defaultValue={
          dialog === 'rename'
            ? file.name
            : dialog === 'chmod'
              ? (file.mode & 0o777).toString(8).padStart(3, '0')
              : ''
        }
        onCancel={() => setDialog(null)}
        onConfirm={(value) => {
          const kind = dialog
          setDialog(null)
          if (kind === 'mkdir') void mkdirAt(value)
          else if (kind === 'rename') void renameTo(value)
          else if (kind === 'chmod') void chmodTo(value)
        }}
      />

      <ConfirmDialog
        open={pendingDelete}
        title={t('files.ui.deleteRemote.title')}
        danger
        confirmText={t('files.ui.delete')}
        message={
          <>
            {t('files.ui.deleteRemote.prefix')}
            {isDir ? t('files.ui.deleteRemote.kindDir') : t('files.ui.deleteRemote.kindFile')}
            <span className="font-medium text-ink">「{file.name}」</span>
            {t('files.ui.deleteRemote.suffix')}
            <div className="mt-2 selectable break-all font-mono text-2xs text-ink-3">{file.path}</div>
            {isDir && <div className="mt-1 text-2xs text-danger">{t('files.ui.deleteRemote.dirWarn')}</div>}
          </>
        }
        onCancel={() => setPendingDelete(false)}
        onConfirm={() => {
          setPendingDelete(false)
          void removeThis()
        }}
      />
    </>
  )
}
