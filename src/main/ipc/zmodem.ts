import { IPC } from '@shared/ipc'
import { zmodemManager } from '../ssh/zmodemBridge'
import { handle } from './handle'

/**
 * ZMODEM IPC：协议状态、确认与落盘都在主进程，渲染层只负责交互。
 *
 * 这里刻意没有「传字节」通道：入站字节由 sessionManager 的原始输出直接喂给
 * Rust 状态机，出站字节由桥接层直接写 transport，不再绕渲染层做 base64。
 */
export function registerZmodemIpc(): void {
  handle(IPC.ZM_CONFIRM, (requestId: string, accepted: boolean, skipExisting?: boolean) =>
    zmodemManager.confirm(requestId, accepted, skipExisting !== false)
  )

  handle(IPC.ZM_CHOOSE_DIR, async (sessionId: string) => {
    const dir = await zmodemManager.chooseDirectory(sessionId)
    return dir ? { canceled: false, dir } : { canceled: true }
  })

  handle(IPC.ZM_ABORT, (sessionId: string) => zmodemManager.abort(sessionId))

  handle(IPC.ZM_STATE, (sessionId: string) => zmodemManager.state(sessionId))
}

export { safeFileName } from '../ssh/zmodemFiles'
