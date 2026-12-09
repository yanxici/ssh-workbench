import { contextBridge, webUtils } from 'electron'
import { connApi, knownHostsApi, serialApi } from './api/conn'
import { eventsApi } from './api/events'
import {
  backupsApi,
  batchApi,
  diagApi,
  discoveryApi,
  execApi,
  firmwareApi,
  metricsApi,
  profilesApi,
  tunnelApi
} from './api/ops'
import { commandApi, historyApi, sessionApi, tftpApi } from './api/session'
import {
  clipApi,
  editorApi,
  errorsApi,
  notifyApi,
  settingsApi,
  supportApi,
  updateApi,
  winApi
} from './api/settings'
import {
  localApi,
  logsApi,
  sftpApi,
  transferApi,
  trzszApi,
  zmodemApi
} from './api/sftp'

/*
 * 这 6 个类型原在 preload/index.ts 中声明，现已收口到 @shared/types，
 * 保留此处的 re-export 以兼容既有 import 路径。
 */
export type {
  ExportCommandsResult,
  ImportCommandsResult,
  KnownHostInfo,
  KnownHostProbe,
  LatencyEvent,
  StorePaths
} from '@shared/types'

/**
 * 预加载桥 —— 渲染进程与主进程通信的唯一出口。
 *
 * 渲染层通过 window.api.* 调用主进程能力，除窗口控制外统一返回 IpcResult<T>。
 */
export const api = {
  conn: connApi,
  session: sessionApi,
  serial: serialApi,
  tftp: tftpApi,
  command: commandApi,
  history: historyApi,
  settings: settingsApi,
  knownHosts: knownHostsApi,
  errors: errorsApi,
  support: supportApi,
  editor: editorApi,
  sftp: sftpApi,
  local: localApi,
  logs: logsApi,
  tunnel: tunnelApi,
  clip: clipApi,
  /**
   * 取拖进窗口的 File 的真实路径。
   *
   * Electron 32 起 File.path 已被移除，官方替代为 webUtils.getPathForFile，
   * 必须在渲染进程侧调用；文件名和内容不出主进程，trzsz 上传由主进程直接 readFile。
   */
  filePathOf: (file: unknown): string =>
    webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]),
  zmodem: zmodemApi,
  trzsz: trzszApi,
  transfer: transferApi,
  diag: diagApi,
  batch: batchApi,
  profiles: profilesApi,
  metrics: metricsApi,
  firmware: firmwareApi,
  discovery: discoveryApi,
  exec: execApi,
  backups: backupsApi,
  win: winApi,
  notify: notifyApi,
  update: updateApi,
  on: eventsApi
}

export type WorkbenchApi = typeof api

declare global {
  interface Window {
    api: WorkbenchApi
  }
}

contextBridge.exposeInMainWorld('api', api)
