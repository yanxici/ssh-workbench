import type { RuntimeLogSnapshot } from '@shared/types'

export interface RefBox<T> {
  current: T
}

export interface RuntimeLogReloadDeps {
  reqSeqRef: RefBox<number>
  mountedRef: RefBox<boolean>
  read: () => Promise<RuntimeLogSnapshot | null>
  setLoading: (loading: boolean) => void
  setLoadFailed: (failed: boolean) => void
  setSnapshot: (snapshot: RuntimeLogSnapshot) => void
}

/**
 * 带序号守卫的运行日志刷新：
 * 并发 reload 或中途触发 clearRuntimeLog 时，旧回包不得覆盖 snapshot、不得误置 loadFailed、
 * 也不得提前清掉较新请求的 loading 态。
 */
export async function runRuntimeLogReload(deps: RuntimeLogReloadDeps): Promise<void> {
  const seq = ++deps.reqSeqRef.current
  deps.setLoading(true)
  deps.setLoadFailed(false)
  try {
    const res = await deps.read()
    if (!deps.mountedRef.current || deps.reqSeqRef.current !== seq) return
    if (res === null) {
      deps.setLoadFailed(true)
      return
    }
    deps.setSnapshot(res)
  } finally {
    if (deps.mountedRef.current && deps.reqSeqRef.current === seq) {
      deps.setLoading(false)
    }
  }
}

export interface RuntimeLogClearDeps {
  reqSeqRef: RefBox<number>
  mountedRef: RefBox<boolean>
  clear: () => Promise<unknown>
  setLoading: (loading: boolean) => void
  setClearing: (clearing: boolean) => void
  setLoadFailed: (failed: boolean) => void
  resetSnapshot: () => void
  onCleared: () => void
}

/**
 * 带序号守卫的运行日志清空：
 * 递增 reqSeqRef 使在途 reload 自动失效（避免清空后旧日志回包复活），并防止重复并发点击。
 */
export async function runRuntimeLogClear(deps: RuntimeLogClearDeps): Promise<void> {
  const seq = ++deps.reqSeqRef.current
  deps.setLoading(false)
  deps.setClearing(true)
  try {
    const ok = await deps.clear()
    if (!deps.mountedRef.current || ok === null) return
    if (deps.reqSeqRef.current !== seq) return
    deps.setLoadFailed(false)
    deps.resetSnapshot()
    deps.onCleared()
  } finally {
    if (deps.mountedRef.current) {
      deps.setClearing(false)
    }
  }
}
