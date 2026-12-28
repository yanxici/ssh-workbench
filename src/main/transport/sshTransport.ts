/**
 * SSH 传输实现。
 *
 * 这里**不负责建连** —— 跳板链、SOCKS/HTTP 代理、主机指纹校验、密码/私钥认证
 * 仍然留在 sessionManager 里（那是 ssh2 专有的、几百行的领域逻辑，搬进通用
 * 传输层只会让抽象变成「SSH 换个壳」）。本实现接一个已经能连上的 `Client`，
 * 负责在其上开 shell、收发数据、调整窗口、关闭。
 *
 * 解码固定 UTF-8：远端 locale 由 SSH 服务端决定，客户端没有可选项。
 */
import { StringDecoder } from 'node:string_decoder'
import type { Client, ClientChannel, TerminalModes } from 'ssh2'
import type { Transport, TransportEvents, TransportOpenOptions } from './types'

/**
 * 标准 POSIX 交互式 PTY 模式。
 *
 * ssh2 在未传 modes 时仅发送空的 TTY_OP_END，远端（尤其是嵌入式 Linux 的 Dropbear
 * 或精简 OpenSSH）可能保留非标准 termios（如 -echo / -onlcr），导致输入无回显或
 * 回车不换行。显式声明核心回显、行规程与换行映射标志，避免依赖对端默认状态。
 */
export const DEFAULT_SSH_PTY_MODES: Readonly<TerminalModes> = {
  ICRNL: 1,
  ISIG: 1,
  ICANON: 1,
  ECHO: 1,
  ECHOE: 1,
  ECHOK: 1,
  ECHOCTL: 1,
  ECHOKE: 1,
  IEXTEN: 1,
  OPOST: 1,
  ONLCR: 1
}

/** 取一个已建立连接的 ssh2 Client；由调用方（sessionManager）提供 */
export type SshClientProvider = () => Promise<Client>

export interface SshTransportOptions {
  /** 懒取连接：open() 时才真正建连，构造阶段不产生副作用 */
  getClient: SshClientProvider
  /** 终端类型，默认 xterm-256color */
  term?: string
}

export class SshTransport implements Transport {
  readonly kind = 'ssh' as const

  private readonly getClient: SshClientProvider
  private readonly term: string
  private readonly events: TransportEvents

  private client?: Client
  private shell?: ClientChannel
  private decoder = new StringDecoder('utf-8')
  private opened = false
  /** 本实现主动调用了 close()：之后 shell/client 的迟到事件不再上报 */
  private closing = false
  /**
   * shell 通道尚未建好时收到的最新尺寸。
   *
   * open() / openShell() 在 await client.shell() 等待远端回复期间（高 RTT 下可达
   * 100ms+），渲染层首帧 fit 往往已经算出真实 cols/rows 并发来 resize —— 此时
   * this.shell 仍是 undefined，直接跳过会导致远端 PTY 永久停留在旧列宽，
   * 表现为自动换行后继续打字回到本行行首覆盖提示符。
   */
  private pendingSize?: { cols: number; rows: number }

  constructor(options: SshTransportOptions, events: TransportEvents) {
    this.getClient = options.getClient
    this.term = options.term ?? 'xterm-256color'
    this.events = events
  }

  /** 取出并清空暂存尺寸（用方法读写避免 TS 跨 await 误把字段收窄为 undefined） */
  private takePendingSize(): { cols: number; rows: number } | undefined {
    const size = this.pendingSize
    this.pendingSize = undefined
    return size
  }

  /** 暴露底层连接：SFTP 挂载、延迟探测等 SSH 专有功能仍要用它 */
  getClientRef(): Client | undefined {
    return this.client
  }

  async open(opts: TransportOpenOptions): Promise<void> {
    if (this.opened) throw new Error('传输层已打开')
    const client = await this.getClient()
    this.client = client

    if (this.closing) {
      /*
       * 建连期间用户已关闭标签。**不能在这里 client.end()**：
       * 子终端（同一连接上再开一个标签）复用的是宿主的 client，
       * 关掉新标签就把宿主的 shell、SFTP、全部端口转发一起掐了。
       * 连接的所有权在 sessionManager：它按 shared.refs 引用计数决定
       * 何时真正断开（见 cleanup），本实现只负责自己的 shell 通道。
       */
      throw new Error('会话已关闭')
    }

    const initial = this.takePendingSize() ?? opts
    const shell = await new Promise<ClientChannel>((resolve, reject) => {
      client.shell(
        {
          term: this.term,
          cols: initial.cols,
          rows: initial.rows,
          modes: { ...DEFAULT_SSH_PTY_MODES }
        },
        (err, channel) => (err ? reject(err) : resolve(channel))
      )
    })

    if (this.closing) {
      try {
        shell.end()
      } catch {
        /* ignore */
      }
      throw new Error('会话已关闭')
    }

    this.shell = shell
    this.opened = true

    /*
     * 协商在途期间又收到过新尺寸：pty-req 已经按 initial 发往远端，
     * 必须在通道就绪瞬间补发一次 window-change 把远端 PTY 拉齐。
     */
    const latest = this.takePendingSize()
    if (latest && (latest.cols !== initial.cols || latest.rows !== initial.rows)) {
      try {
        shell.setWindow(latest.rows, latest.cols, 0, 0)
      } catch {
        /* 连接已断开时忽略 */
      }
    }

    shell.on('data', (chunk: Buffer) => this.emit(chunk))
    // stderr 与 stdout 混在同一条终端里：运维场景下用户要看到报错，
    // 分开显示反而割裂（也是 V1.x 一直的行为）
    shell.stderr.on('data', (chunk: Buffer) => this.emit(chunk))
    shell.on('error', (err: Error) => this.handleClosed(err))
    shell.on('close', () => this.handleClosed())
  }

  write(data: string): void {
    if (!this.shell || this.closing) return
    this.shell.write(data)
  }

  writeBytes(data: Buffer): void {
    if (!this.shell || this.closing) return
    this.shell.write(data)
  }

  resize(cols: number, rows: number): void {
    if (this.closing) return
    if (!this.shell) {
      this.pendingSize = { cols, rows }
      return
    }
    try {
      this.shell.setWindow(rows, cols, 0, 0)
    } catch {
      // 连接已断开时忽略：窗口变化不是关键路径
    }
  }

  close(): void {
    if (this.closing) return
    this.closing = true
    this.pendingSize = undefined
    this.flushDecoder()
    try {
      this.shell?.end()
    } catch {
      /* ignore */
    }
    this.shell = undefined
  }

  /** 底层连接被外部关掉（重连、进程退出）：先刷残余 UTF-8 字节再走断开路径 */
  private handleClosed(error?: Error): void {
    if (this.closing) return
    this.closing = true
    this.pendingSize = undefined
    this.flushDecoder()
    this.shell = undefined
    this.events.onClose(error)
  }

  private emit(chunk: Buffer): void {
    if (this.closing) return
    // StringDecoder 保证跨帧的多字节 UTF-8 字符不被切断
    this.events.onData(chunk, this.decoder.write(chunk))
  }

  /** 关流前吐出 StringDecoder 里残留的半截多字节字符（见 serialTransport.flushDecoder） */
  private flushDecoder(): void {
    try {
      const tail = this.decoder.end()
      if (tail) this.events.onData(Buffer.alloc(0), tail)
    } catch {
      /* decoder 已释放时忽略 */
    }
  }
}
