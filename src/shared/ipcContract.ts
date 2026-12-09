/**
 * IPC ????????? invoke ????????????????????
 *
 * ??????? src/shared/ipcContract/*.ts?????????????
 * ???????????
 */
import type { IpcChannel, IpcEventChannel, IpcInvokeChannel } from './ipc'
import type { IpcEventContract } from './ipcContract/events'
import type { IpcInvokeCoreContract } from './ipcContract/invokeCore'
import type { IpcInvokeFilesContract } from './ipcContract/invokeFiles'
import type { IpcInvokeOpsContract } from './ipcContract/invokeOps'

export * from './ipcContract/types'
export type { IpcEventContract } from './ipcContract/events'

export interface IpcInvokeContract
  extends IpcInvokeCoreContract,
    IpcInvokeFilesContract,
    IpcInvokeOpsContract {}

/* ------------------------------------------------------------------ *
 *  ?????????? / ????????
 * ------------------------------------------------------------------ */

export type IpcInvokeMissing = Exclude<IpcInvokeChannel, keyof IpcInvokeContract>
export type IpcInvokeExtra = Exclude<keyof IpcInvokeContract, IpcInvokeChannel>
export type IpcEventMissing = Exclude<IpcEventChannel, keyof IpcEventContract>
export type IpcEventExtra = Exclude<keyof IpcEventContract, IpcEventChannel>

export const __ipcInvokeCoverage: Record<IpcInvokeMissing, never> = {}
export const __ipcInvokeNoExtra: Record<IpcInvokeExtra, never> = {}
export const __ipcEventCoverage: Record<IpcEventMissing, never> = {}
export const __ipcEventNoExtra: Record<IpcEventExtra, never> = {}

/** ?? IpcChannel ??????????????? */
export type ContractedChannel = IpcChannel
