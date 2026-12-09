import type * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { loadDir, peekDir } from '@/lib/dirCache'
import { requestDirs } from '@/lib/dirLoader'
import type { RemoteFile } from '@shared/types'
import { remoteDirname } from '@/lib/utils'
import { normalizeRemoteDir } from '@/lib/uploadDir'
import { expandChain, flattenTree, type FlatRow } from './treeHelpers'

type SetState<T> = React.Dispatch<React.SetStateAction<T>>

export interface TreeDataState {
  ready: boolean
  error: string | null
  selected: RemoteFile | null
  setSelected: SetState<RemoteFile | null>
  setAttempt: SetState<number>
  loadingLevels: number
  currentDir: string | null
  setCurrentDir: SetState<string | null>
  openDirs: Set<string>
  focusPath: string | null
  setFocusPath: SetState<string | null>
  toggleDir: (p: string) => void
  retryDir: (dir: string) => void
  rows: FlatRow[]
  rootCount: number
}

/**
 * 拍平后的树状态：原来分散在每个 TreeLevel 里，现在统一收在这一层。
 * 负责初始化（取 home 并自动展开）、按需懒加载已展开目录、刷新/重试与拍平。
 */
export function useTreeData({
  sessionId,
  sessionStatus,
  version,
  filterNeedle
}: {
  sessionId: string
  sessionStatus: string
  version: number
  filterNeedle: string
}): TreeDataState {
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<RemoteFile | null>(null)
  /** 手动重试计数（失败后点「重试」触发） */
  const [attempt, setAttempt] = useState(0)
  /** 正在读目录的层级数：>0 时工具栏的刷新图标转起来（点击有反馈） */
  const [loadingLevels, setLoadingLevels] = useState(0)
  /** 当前目录（顶部路径栏显示；双击目录时更新并同步终端 cd） */
  const [currentDir, setCurrentDir] = useState<string | null>(null)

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
  const { rows, rootCount } = useMemo(
    () => flattenTree(dirFiles, dirErrors, syncingDirs, openDirs, filterNeedle),
    [dirFiles, dirErrors, syncingDirs, openDirs, filterNeedle]
  )

  return {
    ready,
    error,
    selected,
    setSelected,
    setAttempt,
    loadingLevels,
    currentDir,
    setCurrentDir,
    openDirs,
    focusPath,
    setFocusPath,
    toggleDir,
    retryDir,
    rows,
    rootCount
  }
}
