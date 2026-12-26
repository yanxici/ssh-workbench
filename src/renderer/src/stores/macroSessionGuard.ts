import { useSessionStore } from './sessionStore'

function isSessionConnected(sessionId: string): boolean {
  const s = useSessionStore.getState().sessions.find((x) => x.id === sessionId)
  return Boolean(s && s.status === 'connected')
}

export interface MacroDisconnectGuard {
  /** 会话自启动以来是否始终保持 connected（一旦断开即永久锁存 false，自动重连亦不恢复） */
  isConnected: () => boolean
  /** 可被断线瞬间唤醒中止的延时，避免 wait 30s 在断线后继续悬挂 */
  sleep: (ms: number) => Promise<void>
  /** 解除 store 订阅并清理待决定时器 */
  dispose: () => void
}

/**
 * 为单次宏执行建立断线锁存守卫：
 * 订阅 useSessionStore，一旦目标 sessionId 离开 'connected' 或消失，
 * 立即永久锁存 disconnected=true 并唤醒正在等待的 sleep。
 */
export function createMacroDisconnectGuard(sessionId: string): MacroDisconnectGuard {
  let disconnected = false
  let wakeWaiter: (() => void) | null = null

  const checkAndLatch = (): void => {
    if (disconnected) return
    if (!isSessionConnected(sessionId)) {
      disconnected = true
      const wake = wakeWaiter
      wakeWaiter = null
      wake?.()
    }
  }

  const unsubscribe = useSessionStore.subscribe(() => {
    checkAndLatch()
  })
  checkAndLatch()

  const sleep = (ms: number): Promise<void> => {
    checkAndLatch()
    if (disconnected || ms <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (wakeWaiter === finish) wakeWaiter = null
        resolve()
      }
      const timer = setTimeout(finish, ms)
      wakeWaiter = finish
      checkAndLatch()
    })
  }

  const dispose = (): void => {
    unsubscribe()
    const wake = wakeWaiter
    wakeWaiter = null
    wake?.()
  }

  return {
    isConnected: () => {
      checkAndLatch()
      return !disconnected
    },
    sleep,
    dispose
  }
}
