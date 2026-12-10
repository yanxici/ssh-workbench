import { StringDecoder } from 'node:string_decoder'
import { openNativePty } from '../native'
import type { NativePtyHandle, NativePtyOptions } from '../native/types'
import type { Transport, TransportEvents, TransportOpenOptions } from './types'

export type LocalPtyFactory = (
  options: NativePtyOptions,
  onData: (chunk: Buffer) => void,
  onExit?: (exitCode: number | null) => void
) => NativePtyHandle

export interface LocalPtyTransportOptions {
  program: string
  args?: string[]
  cwd?: string
  /** 测试注入点：默认调用原生 openNativePty */
  ptyFactory?: LocalPtyFactory
}

/**
 * 本地 PTY 传输实现。
 *
 * 与 SshTransport 对齐：UTF-8 流式解码防止多字节字符被分片截断，
 * open 之前收到的 resize 暂存在 pendingSize 里并在就绪后补齐。
 */
export class LocalPtyTransport implements Transport {
  readonly kind = 'local' as const

  private readonly options: LocalPtyTransportOptions
  private readonly hooks: TransportEvents
  private readonly decoder = new StringDecoder('utf-8')
  private pty?: NativePtyHandle
  private opened = false
  private closing = false
  private pendingSize?: { cols: number; rows: number }

  constructor(options: LocalPtyTransportOptions, events: TransportEvents) {
    this.options = options
    this.hooks = events
  }

  private takePendingSize(): { cols: number; rows: number } | undefined {
    const size = this.pendingSize
    this.pendingSize = undefined
    return size
  }

  open(opts: TransportOpenOptions): Promise<void> {
    try {
      if (this.opened) throw new Error('传输层已打开')
      if (this.closing) throw new Error('会话已关闭')

      const initial = this.takePendingSize() ?? opts
      const factory = this.options.ptyFactory ?? openNativePty
      const pty = factory(
        {
          program: this.options.program,
          args: this.options.args,
          cwd: this.options.cwd,
          cols: initial.cols,
          rows: initial.rows
        },
        (chunk) => this.emit(chunk),
        () => this.handleExit()
      )

      if (this.closing) {
        try {
          pty.close()
        } catch {
          /* ignore */
        }
        throw new Error('会话已关闭')
      }

      this.pty = pty
      this.opened = true

      const latest = this.takePendingSize()
      if (latest && (latest.cols !== initial.cols || latest.rows !== initial.rows)) {
        try {
          pty.resize(latest.cols, latest.rows)
        } catch {
          /* 进程已退出时忽略 */
        }
      }
      return Promise.resolve()
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }
  }

  write(text: string): void {
    if (!this.pty || this.closing) return
    this.pty.write(Buffer.from(text, 'utf8'))
  }

  writeBytes(bytes: Buffer): void {
    if (!this.pty || this.closing) return
    this.pty.write(bytes)
  }

  resize(cols: number, rows: number): void {
    if (this.closing) return
    if (!this.pty) {
      this.pendingSize = { cols, rows }
      return
    }
    try {
      this.pty.resize(cols, rows)
    } catch {
      /* 进程已退出时忽略 */
    }
  }

  close(): void {
    if (this.closing) return
    this.closing = true
    this.pendingSize = undefined
    this.flushDecoder()
    const pty = this.pty
    this.pty = undefined
    if (!pty) return
    try {
      pty.close()
    } catch {
      /* ignore */
    }
  }

  private handleExit(): void {
    if (this.closing) return
    this.closing = true
    this.pendingSize = undefined
    this.flushDecoder()
    const pty = this.pty
    this.pty = undefined
    if (pty) {
      try {
        pty.close()
      } catch {
        /* ignore */
      }
    }
    this.hooks.onClose()
  }

  private emit(chunk: Buffer): void {
    if (this.closing) return
    this.hooks.onData(chunk, this.decoder.write(chunk))
  }

  private flushDecoder(): void {
    try {
      const tail = this.decoder.end()
      if (tail) this.hooks.onData(Buffer.alloc(0), tail)
    } catch {
      /* decoder 已释放时忽略 */
    }
  }
}
