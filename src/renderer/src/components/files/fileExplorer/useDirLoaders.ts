import { useEffect, useMemo, useRef } from 'react'
import { tNow } from '@/i18n'
import { invalidateDir, loadDirs, peekDir } from '@/lib/dirCache'
import { requestDirs } from '@/lib/dirLoader'
import { buildRows, PREFETCH_DIRS, type TreeNode } from './explorerHelpers'
import type { DirState } from './useDirState'

/**
 * 目录加载 effect：根目录（含刷新时的子目录后台重验）、已展开目录批量补齐、空闲预取。
 * 以及由数据拼出的扁平行与过滤结果。
 *
 * 必须在「换会话重置」effect 之后调用（effect 按声明顺序执行）。
 * 依赖数组里多出的 setter / ref 身份稳定，不会让 effect 额外重跑。
 */
export function useDirLoaders({
  sessionId,
  connected,
  currentDir,
  version,
  openDirs,
  filter,
  dirs
}: {
  sessionId: string | null
  connected: boolean
  currentDir: string
  version: number
  openDirs: Set<string>
  filter: string
  dirs: DirState
}): { rows: TreeNode[] | null; filteredRows: TreeNode[] | null } {
  const {
    roots,
    setRoots,
    setRootError,
    subDirs,
    setSubDirs,
    dirErrors,
    setDirErrors,
    setLoading,
    pendingRef,
    lastSigRef
  } = dirs
  /* 展开状态在 effect 里也要读（不想因为它变化就整条 effect 重跑） */
  const openDirsRef = useRef(openDirs)
  openDirsRef.current = openDirs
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
     * 这批目录重新验证一遍（见下面 childTimer）。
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
    // openDirs 不进依赖：展开/折叠不该触发根目录重拉（这里只读 openDirsRef）。
  }, [
    sessionId,
    connected,
    currentDir,
    version,
    lastSigRef,
    pendingRef,
    setSubDirs,
    setDirErrors,
    setRoots,
    setRootError,
    setLoading
  ])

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
  }, [sessionId, connected, roots, openDirs, subDirs, pendingRef, setSubDirs, setDirErrors])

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
  const rows = useMemo<TreeNode[] | null>(
    () => (roots ? buildRows(roots, subDirs, openDirs, dirErrors) : null),
    [roots, subDirs, openDirs, dirErrors]
  )

  const filteredRows = useMemo(() => {
    if (!rows) return null
    const needle = filter.trim().toLowerCase()
    if (!needle) return rows
    return rows.filter((row) => row.file.name.toLowerCase().includes(needle))
  }, [rows, filter])

  return { rows, filteredRows }
}
