import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { IpcEventChannel, IpcInvokeChannel } from '@shared/ipc'
import type { IpcEventContract, IpcInvokeContract } from '@shared/ipcContract'
import type { IpcResult } from '@shared/types'

type InvokeArgs<C extends IpcInvokeChannel> =
  IpcInvokeContract[C] extends { args: infer A extends unknown[] } ? A : never
type InvokeResult<C extends IpcInvokeChannel> = IpcInvokeContract[C]['result']

/**
 * 强类型 invoke：参数元组与返回类型都来自 IpcInvokeContract。
 *
 * 注意这里没有把 `channel` 放宽成 string —— 放宽会让契约覆盖断言形同虚设。
 */
export function invoke<C extends IpcInvokeChannel>(
  channel: C,
  ...args: InvokeArgs<C>
): Promise<IpcResult<InvokeResult<C>>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<IpcResult<InvokeResult<C>>>
}

/** 少数窗口控制通道不包 IpcResult（返回值就是裸的 void/boolean）。 */
export function invokeRaw<C extends IpcInvokeChannel>(
  channel: C,
  ...args: InvokeArgs<C>
): Promise<InvokeResult<C>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<InvokeResult<C>>
}

export function subscribe<C extends IpcEventChannel>(
  channel: C,
  cb: (payload: IpcEventContract[C]) => void
): () => void {
  const listener = (_event: IpcRendererEvent, payload: IpcEventContract[C]): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}
