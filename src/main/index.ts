import { app, BrowserWindow, Menu } from 'electron'
import { optimizer } from '@electron-toolkit/utils'
import { registerAllIpc } from './ipc'
import { sessionManager } from './ssh/sessionManager'
import { sftpManager } from './ssh/sftpManager'
import { configureWindowsAppUserModelId } from './window/appUserModelId'
import { applyPreReadyFlags, bootLog, installGlobalErrorHandlers, log } from './bootstrap/logging'
import { createWindow } from './bootstrap/window'
import {
  prepareDeferredServices,
  scheduleDeferredServices,
  wireServiceEvents
} from './bootstrap/wiring'
import {
  registerChildProcessGuard,
  registerQuitLifecycle,
  registerSecondInstanceHandler
} from './bootstrap/lifecycle'

installGlobalErrorHandlers()
const startupPrefs = applyPreReadyFlags()

/* ------------------------------------------------------------------ *
 *  生命周期
 * ------------------------------------------------------------------ */

const gotLock = app.requestSingleInstanceLock()
bootLog('requestSingleInstanceLock:', String(gotLock))
if (!gotLock) {
  log('another instance holds the lock, exiting')
  bootLog('no lock, exiting')
  app.quit()
} else {
  registerSecondInstanceHandler()

  void app.whenReady().then(() => {
    log('app ready')
    bootLog('app ready')
    const appliedAumid = configureWindowsAppUserModelId()
    log('aumid:', appliedAumid ?? 'deferred (packaged .lnk scan after first paint)')
    bootLog('aumid configured:', appliedAumid ?? 'deferred')
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    registerChildProcessGuard()

    // 无边框自绘标题栏：去掉默认菜单（菜单的加速键也一并不存在，属预期）
    Menu.setApplicationMenu(null)

    wireServiceEvents()
    sessionManager.setProbeBusyChecker((sessionId) => sftpManager.hasActiveReadStream(sessionId))

    registerAllIpc()
    log('ipc registered')
    bootLog('ipc registered')

    const deferredServices = prepareDeferredServices()
    const win = createWindow(startupPrefs)
    log('window created')
    bootLog('window created')

    scheduleDeferredServices(win, deferredServices)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(startupPrefs)
    })
  })

  registerQuitLifecycle()
}
