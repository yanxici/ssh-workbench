/**
 * 把 portix-napi 的串口句柄适配成 SerialTransport 使用的 EventEmitter 形状。
 *
 * 为什么不把 native 逻辑塞进 SerialTransport：测试通过 portFactory 注入假端口，
 * 生产路径需要真实的异步打开和事件桥接。适配层保持边界清晰，transport 的
 * 换行、编码、节流与 DTR 脉冲逻辑完全不用改。
 */
import { EventEmitter } from 'node:events'
import type { SerialConfig } from '@shared/types'
import { openSerialPortNative } from '../native'
import type { NativeSerialPortHandle } from '../native/types'

export interface SerialPortLike extends EventEmitter {
  isOpen: boolean
  open: (callback: (err?: Error | null) => void) => void
  write: (data: Buffer | string) => boolean
  close: (callback?: (err?: Error | null) => void) => void
  set: (
    options: { dtr?: boolean; rts?: boolean; brk?: boolean },
    callback?: (err?: Error | null) => void
  ) => void
  update?: (
    options: { baudRate?: number },
    callback?: (err?: Error | null) => void
  ) => void
}

export class NativeSerialPortAdapter extends EventEmitter implements SerialPortLike {
  isOpen = false
  private handle: NativeSerialPortHandle | null = null
  private readonly opening: Promise<void>
  private openError: Error | null = null
  private closedByUs = false
  private closeEmitted = false

  constructor(config: SerialConfig) {
    super()
    const opening = openSerialPortNative(config, (event) => {
      if (event.kind === 'data' && event.data) {
        this.emit('data', event.data)
        return
      }
      if (event.kind === 'error') {
        this.emit('error', new Error(event.error || '串口读取失败'))
        return
      }
      if (event.kind === 'closed') this.emitClosed()
    })
    if (!opening) throw new Error('Rust 串口核心不可用')
    this.opening = opening.then(
      (handle) => {
        this.handle = handle
        if (this.closedByUs) {
          handle.close()
          this.handle = null
          return
        }
        this.isOpen = true
      },
      (err: unknown) => {
        this.openError = err instanceof Error ? err : new Error(String(err))
      }
    )
  }

  open(callback: (err?: Error | null) => void): void {
    void this.opening.then(() => {
      if (this.openError) callback(this.openError)
      else if (this.closedByUs) callback(new Error('会话已关闭'))
      else callback(null)
    })
  }

  write(data: Buffer | string): boolean {
    if (!this.handle || !this.isOpen) return false
    try {
      this.handle.write(Buffer.isBuffer(data) ? data : Buffer.from(data))
      return true
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)))
      return false
    }
  }

  close(callback?: (err?: Error | null) => void): void {
    this.closedByUs = true
    this.isOpen = false
    if (this.handle) {
      try {
        this.handle.close()
      } catch {
        /* 句柄已失效时忽略 */
      }
      this.handle = null
    }
    callback?.(null)
    this.emitClosed()
  }

  set(
    options: { dtr?: boolean; rts?: boolean; brk?: boolean },
    callback?: (err?: Error | null) => void
  ): void {
    try {
      if (options.dtr !== undefined || options.rts !== undefined) {
        this.handle?.setSignals(options.dtr ?? null, options.rts ?? null)
      }
      if (options.brk !== undefined) this.handle?.setBreak(options.brk)
      callback?.(null)
    } catch (err) {
      callback?.(err instanceof Error ? err : new Error(String(err)))
    }
  }

  update(
    options: { baudRate?: number },
    callback?: (err?: Error | null) => void
  ): void {
    if (options.baudRate === undefined || !this.handle) {
      callback?.(new Error('当前串口驱动不支持在线改波特率'))
      return
    }
    try {
      this.handle.setBaudRate(options.baudRate)
      callback?.(null)
    } catch (err) {
      callback?.(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private emitClosed(): void {
    if (this.closeEmitted) return
    this.closeEmitted = true
    this.isOpen = false
    this.emit('close')
  }
}
