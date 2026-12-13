import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { WinCloseReplyInput, WinCloseRequestEvent } from '@shared/types'

interface PendingClose {
  token: string
  acked: boolean
  timer: NodeJS.Timeout
}

interface CloseState {
  loaded: boolean
  allowClose: boolean
  pending: PendingClose | null
  onCancel?: () => void
}

const guards = new WeakMap<BrowserWindow, CloseState>()

function clearPending(state: CloseState): void {
  if (state.pending) clearTimeout(state.pending.timer)
  state.pending = null
}

export function approveForceClose(win: BrowserWindow | null): void {
  const state = win && guards.get(win)
  if (!state) return
  clearPending(state)
  state.allowClose = true
}

function finishClose(win: BrowserWindow): void {
  approveForceClose(win)
  if (!win.isDestroyed()) win.close()
}

// app.quit() 被拦下后，取消关窗也必须撤回退出意图（macOS 允许单独关窗）。
export function needsCloseApproval(win: BrowserWindow, onCancel: () => void): boolean {
  const state = guards.get(win)
  if (!state || state.allowClose || win.isDestroyed()) return false
  state.onCancel = onCancel
  return true
}

export function replyToClose(win: BrowserWindow, input: unknown): void {
  const state = guards.get(win)
  if (!state?.pending || !input || typeof input !== 'object') return
  const { token, action } = input as Partial<WinCloseReplyInput>
  if (typeof token !== 'string' || !token || token !== state.pending.token) return
  if (action === 'pending') {
    state.pending.acked = true
    clearTimeout(state.pending.timer)
  } else if (action === 'cancel') {
    clearPending(state)
    state.onCancel?.()
    state.onCancel = undefined
  } else if (action === 'allow') {
    finishClose(win)
  }
}

export function bindCloseGuard(win: BrowserWindow, smoke: boolean): void {
  const state: CloseState = { loaded: false, allowClose: smoke, pending: null }
  guards.set(win, state)
  const unavailable = (): void => {
    state.loaded = false
    // 渲染进程可能已确认收到请求，随后才崩溃，此时握手计时器已经撤销。
    if (state.pending) finishClose(win)
  }
  win.webContents.on('render-process-gone', unavailable)
  win.webContents.on('did-fail-load', (_event, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame !== false) unavailable()
  })
  win.webContents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) unavailable()
  })
  win.webContents.on('did-finish-load', () => {
    state.loaded = true
  })
  win.once('closed', () => {
    clearPending(state)
    guards.delete(win)
  })
  win.on('close', (event) => {
    if (state.allowClose || win.isDestroyed() || !state.loaded || win.webContents.isDestroyed()) return
    event.preventDefault()
    if (state.pending) {
      if (win.isMinimized()) win.restore()
      win.focus()
      return
    }
    const token = randomUUID()
    const timer = setTimeout(() => {
      if (state.pending?.token !== token || state.pending.acked) return
      console.warn('[main] 关闭请求在 1500ms 内未获回应，继续关窗')
      finishClose(win)
    }, 1500)
    state.pending = { token, acked: false, timer }
    try {
      win.webContents.send(IPC.EVT_WIN_CLOSE_REQUEST, { token } satisfies WinCloseRequestEvent)
    } catch (error) {
      console.warn('[main] 关闭请求发送失败', error)
      if (state.pending?.token === token) finishClose(win)
    }
  })
}
