import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import { approveForceClose, bindCloseGuard } from '../../src/main/window/closeGuard'
import { registerQuitLifecycle } from '../../src/main/bootstrap/lifecycle'
import { registerWindowUpdateIpc } from '../../src/main/ipc/windowUpdate'

const app = Object.assign(new EventEmitter(), { quit: vi.fn(() => quit()), getVersion: () => '2.9.4' })
const autoUpdater = new EventEmitter()
const install = vi.fn()
const cleanup = vi.fn()
const flush = vi.fn(async () => {})
const handlers = new Map<string, (event: unknown, input?: unknown) => void>()
let current: BrowserWindow | null

vi.mock('electron', () => ({
  get app() { return app },
  get autoUpdater() { return autoUpdater },
  BrowserWindow: { fromWebContents: (sender: unknown) => sender },
  ipcMain: { handle: (name: string, fn: () => void) => handlers.set(name, fn) }
}))
vi.mock('../../src/main/ipc/handle', () => ({ handle: vi.fn() }))
vi.mock('../../src/main/util/internalPage', () => ({ isTrustedIpcFrame: (e: { trusted: boolean }) => e.trusted }))
vi.mock('../../src/main/window/notifier', () => ({}))
vi.mock('../../src/main/updater', () => ({}))
vi.mock('../../src/main/updater/helpers', () => ({
  isPortable: () => false,
  getAutoUpdater: () => ({ quitAndInstall: install })
}))
vi.mock('../../src/main/store/errorLog', () => ({ recordError: async () => null }))
vi.mock('../../src/main/updaterChannel', () => ({ MIRROR_PAGE: '', RELEASE_PAGE: '' }))
vi.mock('../../src/main/windowRef', () => ({ getMainWindow: () => current }))
vi.mock('../../src/main/bootstrap/logging', () => ({ bootLog: vi.fn() }))
vi.mock('../../src/main/app/settingsService', () => ({}))
vi.mock('../../src/main/store/repository', () => ({}))
vi.mock('../../src/main/ssh/sessionManager', () => ({ sessionManager: { closeAll: () => cleanup() } }))
vi.mock('../../src/main/ssh/recorder', () => ({ recorder: { stopAllAndFlush: async () => {} } }))
vi.mock('../../src/main/transport/serialWatcherHolder', () => ({ getSerialWatcher: () => null }))
vi.mock('../../src/main/tftp/server', () => ({ tftpServer: { stop: vi.fn() } }))
vi.mock('../../src/main/store/castLogStore', () => ({ closeAllCastLogs: vi.fn() }))
vi.mock('../../src/main/store/jsonStore', () => ({ JsonStore: { flushAll: () => flush() } }))

function quit(): boolean {
  const preventDefault = vi.fn()
  app.emit('before-quit', { preventDefault })
  return !preventDefault.mock.calls.length
}

function createWindow(smoke = false, loaded = true) {
  let destroyed = false
  const send = vi.fn((_channel: string, _payload: { token: string }) => {})
  const webContents = Object.assign(new EventEmitter(), { send, isDestroyed: () => destroyed })
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => destroyed,
    isMinimized: () => true,
    focus: vi.fn(),
    restore: vi.fn(),
    close: vi.fn(() => {
      const preventDefault = vi.fn()
      win.emit('close', { preventDefault })
      if (preventDefault.mock.calls.length) return
      destroyed = true
      current = null
      win.emit('closed')
      app.emit('window-all-closed')
    })
  })
  current = win as unknown as BrowserWindow
  bindCloseGuard(current, smoke)
  if (loaded) webContents.emit('did-finish-load')
  const token = () => send.mock.calls.at(-1)![1].token
  const reply = (action: string, id = token(), trusted = true) =>
    handlers.get(IPC.WIN_CLOSE_REPLY)!({ sender: win, trusted }, { token: id, action })
  return { win, send, token, reply, webContents }
}

beforeEach(() => {
  vi.useFakeTimers()
  registerWindowUpdateIpc()
})
afterEach(() => {
  app.removeAllListeners()
  autoUpdater.removeAllListeners()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('无修改时直接放行，关闭回收握手计时器', () => {
  const { win, send, reply, token } = createWindow()
  handlers.get(IPC.WIN_CLOSE)!({ sender: win, trusted: true })
  expect(send).toHaveBeenCalledWith(IPC.EVT_WIN_CLOSE_REQUEST, { token: expect.any(String) })
  expect(token()).toBeTruthy()
  reply('allow')
  expect(win.isDestroyed()).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('确认收到后无限等待，重复关闭只聚焦，取消后旧令牌及未授权回复均无效', () => {
  const { win, send, reply, token } = createWindow()
  win.close()
  const old = token()
  reply('pending')
  expect(vi.getTimerCount()).toBe(0)
  vi.advanceTimersByTime(60_000)
  win.close()
  expect(win.restore).toHaveBeenCalledOnce()
  expect(win.focus).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
  reply('cancel')
  win.close()
  expect(token()).not.toBe(old)
  reply('allow', old)
  reply('allow', '')
  reply('allow', token(), false)
  reply('invalid')
  expect(win.isDestroyed()).toBe(false)
  reply('pending')
  vi.advanceTimersByTime(5000)
  reply('allow')
  expect(win.isDestroyed()).toBe(true)
})

it('没有回应时在第 1500 毫秒关闭', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { win } = createWindow()
  win.close()
  vi.advanceTimersByTime(1499)
  expect(win.isDestroyed()).toBe(false)
  vi.advanceTimersByTime(1)
  expect(win.isDestroyed()).toBe(true)
  expect(warn).toHaveBeenCalledOnce()
})

it.each(['render-process-gone', 'did-fail-load'])('%s 发生在已确认请求之后仍能退出', (event) => {
  const { win, reply, webContents } = createWindow()
  win.close()
  reply('pending')
  webContents.emit(event)
  expect(win.isDestroyed()).toBe(true)
})

it('未加载、冒烟、强制重启时放行', () => {
  for (const { win, send } of [createWindow(false, false), createWindow(true)]) {
    win.close()
    expect(win.isDestroyed()).toBe(true)
    expect(send).not.toHaveBeenCalled()
  }
  const { win, send } = createWindow()
  approveForceClose(current)
  win.close()
  expect(win.isDestroyed()).toBe(true)
  expect(send).not.toHaveBeenCalled()
})

it('直接退出先问窗口，取消保留会话，再次退出批准后只清理和刷盘一次', async () => {
  const { win, reply } = createWindow()
  registerQuitLifecycle()
  expect(quit()).toBe(false)
  expect(win.close).toHaveBeenCalledOnce()
  reply('pending')
  expect(quit()).toBe(false)
  reply('cancel')
  expect(cleanup).not.toHaveBeenCalled()
  expect(flush).not.toHaveBeenCalled()
  expect(quit()).toBe(false)
  reply('allow')
  expect(quit()).toBe(false)
  expect(cleanup).toHaveBeenCalledOnce()
  expect(flush).toHaveBeenCalledOnce()
  expect(cleanup.mock.invocationCallOrder[0]).toBeLessThan(flush.mock.invocationCallOrder[0])
  await vi.advanceTimersByTimeAsync(0)
  expect(app.quit).toHaveLastReturnedWith(true)
})

it('安装启动失败后仍协商关窗，只有安装器确认重启后才强制放行', async () => {
  const { quitAndInstall, rt } = await import('../../src/main/updater/state')
  rt.initialized = true
  const { win, send, reply } = createWindow()
  install.mockImplementationOnce(() => { throw new Error('installer failed') })
  quitAndInstall()
  expect(autoUpdater.listenerCount('before-quit-for-update')).toBe(0)
  win.close()
  expect(send).toHaveBeenCalledOnce()
  reply('pending')
  quitAndInstall()
  expect(install).toHaveBeenCalledWith(false, true)
  autoUpdater.emit('before-quit-for-update')
  win.close()
  expect(win.isDestroyed()).toBe(true)
  expect(send).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
