import { useCallback, useRef, useState } from 'react'
import type { RemoteFile } from '@shared/types'
import type { MutRef, SetState } from './explorerHelpers'

export interface DirState {
  loading: boolean
  setLoading: SetState<boolean>
  roots: { dir: string; files: RemoteFile[] } | null
  setRoots: SetState<{ dir: string; files: RemoteFile[] } | null>
  rootError: string | null
  setRootError: SetState<string | null>
  subDirs: Map<string, RemoteFile[]>
  setSubDirs: SetState<Map<string, RemoteFile[]>>
  dirErrors: Map<string, string>
  setDirErrors: SetState<Map<string, string>>
  pendingRef: MutRef<Set<string>>
  lastSigRef: MutRef<string>
  /** 换会话时把目录数据全部作废（身份稳定，可进 effect 依赖） */
  resetDirs: () => void
}

/**
 * 目录树数据：根目录一份 + 每个展开目录一份，按需加载。
 *
 * 只声明状态，不含 effect —— 加载 effect 在 useDirLoaders 里，
 * 必须排在「换会话重置」effect 之后执行（effect 按声明顺序跑）。
 *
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
export function useDirState(): DirState {
  const [loading, setLoading] = useState(false)
  const [roots, setRoots] = useState<{ dir: string; files: RemoteFile[] } | null>(null)
  const [rootError, setRootError] = useState<string | null>(null)
  const [subDirs, setSubDirs] = useState<Map<string, RemoteFile[]>>(new Map())
  /** 子目录读取失败的原因：失败目录在树里显示一行错误，而不是永远转圈 */
  const [dirErrors, setDirErrors] = useState<Map<string, string>>(new Map())
  /** 在途的目录集合：避免同一目录被两轮 effect 同时请求 */
  const pendingRef = useRef<Set<string>>(new Set())
  /** 上一次的「目录\0版本」签名：用来区分「换了目录」和「用户按了刷新」 */
  const lastSigRef = useRef<string>('')

  const resetDirs = useCallback((): void => {
    /*
     * 换会话必须把这些一起清掉，否则两台机器上同名路径（/root、/tmp…）会串味：
     *   - subDirs / pendingRef：上一台主机的子目录列表会被当成这一台的直接上屏
     *   - lastSigRef：签名只含目录名时，「同目录、不同主机」判定成没换 → 不重拉
     */
    setSubDirs(new Map())
    setDirErrors(new Map())
    pendingRef.current.clear()
    lastSigRef.current = ''
    /*
     * 目录列表本身也要清：setRoots(null) 让加载 effect 在新会话的
     * currentDir 就绪前不渲染上一台主机的文件（否则两台机器同名目录会
     * 闪一帧别人的文件）。
     */
    setRoots(null)
    setRootError(null)
  }, [])

  return {
    loading,
    setLoading,
    roots,
    setRoots,
    rootError,
    setRootError,
    subDirs,
    setSubDirs,
    dirErrors,
    setDirErrors,
    pendingRef,
    lastSigRef,
    resetDirs
  }
}
