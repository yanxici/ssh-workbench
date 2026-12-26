import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'

const sendToMainWindow = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  app: { getPath: () => '', getVersion: () => '2.9.6-test' },
  BrowserWindow: class {}
}))
vi.mock('../../src/main/windowRef', () => ({
  sendToMainWindow
}))
vi.mock('../../src/main/store/repository', () => ({
  ensureSeeded: vi.fn(),
  getSettings: vi.fn(),
  listConnections: vi.fn()
}))
vi.mock('../../src/main/ssh/batchExec', () => ({ batchRunner: { setProgressHandler: vi.fn() } }))
vi.mock('../../src/main/ssh/diagnostics', () => ({ diagnosticsRunner: { setProgressHandler: vi.fn() } }))
vi.mock('../../src/main/ssh/firmware', () => ({ firmwareOps: { setLogHandler: vi.fn() } }))
vi.mock('../../src/main/ssh/metrics', () => ({ metricsSampler: { setEventHandler: vi.fn(), onSessionClosed: vi.fn() } }))
vi.mock('../../src/main/ssh/netScan', () => ({ netScanner: { setProgressHandler: vi.fn() } }))
vi.mock('../../src/main/updater', () => ({ initUpdater: vi.fn(), registerDeferredUpdaterInit: vi.fn() }))
vi.mock('../../src/main/tftp/server', () => ({ tftpServer: { setLogHandler: vi.fn() } }))
vi.mock('../../src/main/ssh/sessionManager', () => ({
  sessionManager: {
    setHandlers: vi.fn(),
    setSftpPrewarm: vi.fn(),
    setReconnectHandler: vi.fn(),
    setOnClosed: vi.fn(),
    setOnConnected: vi.fn(),
    setOnReconnectGaveUp: vi.fn(),
    resumeSerialSessions: vi.fn()
  }
}))
vi.mock('../../src/main/ssh/ssh2Loader', () => ({ loadSsh2: vi.fn() }))
vi.mock('../../src/main/transport/serialWatcher', () => ({ SerialWatcher: class {} }))
vi.mock('../../src/main/transport/serialWatcherHolder', () => ({ setSerialWatcher: vi.fn() }))
vi.mock('../../src/main/ssh/sftpManager', () => ({
  sftpManager: {
    setProgressHandler: vi.fn(),
    setModeHandler: vi.fn(),
    prewarm: vi.fn(),
    clearSession: vi.fn(),
    closeSession: vi.fn()
  }
}))
vi.mock('../../src/main/ssh/portForward', () => ({
  tunnelManager: {
    setStatusHandler: vi.fn(),
    onSessionClosed: vi.fn(),
    onSessionConnected: vi.fn(),
    onReconnectGaveUp: vi.fn()
  }
}))
vi.mock('../../src/main/store/transferRecord', () => ({
  setRecordChangeHandler: vi.fn(),
  sweepStale: vi.fn(async () => {})
}))
vi.mock('../../src/main/window/appUserModelId', () => ({
  refreshWindowsAppUserModelIdDeferred: vi.fn(async () => null)
}))
vi.mock('../../src/main/window/taskbar', () => ({ onTransferProgress: vi.fn() }))

import {
  enqueueOrEmitStoreNotice,
  flushStoreNoticesOnDomReady,
  resetStoreNoticeBufferForTests,
  resetStoreNoticeDelivery
} from '../../src/main/bootstrap/wiring'

describe('启动期 StoreNotice 在 dom-ready 前缓冲并一次性冲刷', () => {
  beforeEach(() => {
    sendToMainWindow.mockReset()
    resetStoreNoticeBufferForTests()
  })

  it('dom-ready 之前触发的 .portix-recover / 降级通知先缓存，dom-ready 到达后按顺序只发送一次', () => {
    enqueueOrEmitStoreNotice({
      kind: 'recovered-from-backup',
      file: '/data/hosts.json',
      fileName: 'hosts.json',
      backup: '/data/hosts.json.portix-recover'
    })
    enqueueOrEmitStoreNotice({
      kind: 'degraded-write',
      file: '/data/settings.json',
      fileName: 'settings.json',
      code: 'EACCES'
    })

    // 窗口未到达 dom-ready 时不得提前丢发
    expect(sendToMainWindow).not.toHaveBeenCalled()

    flushStoreNoticesOnDomReady()
    expect(sendToMainWindow).toHaveBeenCalledTimes(2)
    expect(sendToMainWindow).toHaveBeenNthCalledWith(1, IPC.EVT_STORE_NOTICE, {
      kind: 'recovered-from-backup',
      fileName: 'hosts.json',
      code: undefined
    })
    expect(sendToMainWindow).toHaveBeenNthCalledWith(2, IPC.EVT_STORE_NOTICE, {
      kind: 'degraded-write',
      fileName: 'settings.json',
      code: 'EACCES'
    })

    // 再次触发 flush 不重复发送
    flushStoreNoticesOnDomReady()
    expect(sendToMainWindow).toHaveBeenCalledTimes(2)

    // dom-ready 之后的通知直接实时发送
    enqueueOrEmitStoreNotice({
      kind: 'recovered-from-backup',
      file: '/data/snippets.json',
      fileName: 'snippets.json'
    })
    expect(sendToMainWindow).toHaveBeenCalledTimes(3)

    // 窗口关闭重建后重新进入缓冲态
    resetStoreNoticeDelivery()
    enqueueOrEmitStoreNotice({
      kind: 'recovered-from-backup',
      file: '/data/after-recreate.json',
      fileName: 'after-recreate.json'
    })
    expect(sendToMainWindow).toHaveBeenCalledTimes(3)
    flushStoreNoticesOnDomReady()
    expect(sendToMainWindow).toHaveBeenCalledTimes(4)
  })
})
