import dgram from 'node:dgram'
import { promises as fs } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { TftpLogEvent, TftpServerState } from '@shared/types'
import {
  tftpClampBlockSizeNative,
  tftpClampWindowSizeNative,
  tftpDataPacketNative,
  tftpErrorPacketNative,
  tftpOackPacketNative,
  tftpParseRrqNative
} from '../native'
import {
  createTftpPacketCodec,
  ERR_ACCESS,
  ERR_ILLEGAL,
  ERR_NOT_FOUND,
  formatSize,
  localAddresses,
  OP_RRQ,
  OP_WRQ,
  resolveTftpIoMode,
  RETRY_TIMEOUT_MS,
  type TftpIoMode,
  type TftpIoStats,
  type TftpLogHandler
} from './packet'
import {
  createTransfer,
  handleTransferMessage,
  fillWindow,
  sendPacket,
  snapshotTransferStats,
  type Transfer,
  type TransferSessionHooks
} from './session'

/**
 * 内置 TFTP 服务端（RFC 1350，只读，单文件）。
 *
 * 为什么要有这个文件：
 *   7628 刷机流程第一步是「PC 打开 tftp 工具，选固件路径，板子在 U-Boot 里
 *   tftpboot 拉固件」。也就是说刷一块板子要先装一个第三方 TFTP 软件、
 *   记住固件目录、还要保证它监听在 69 端口。现场装机的人不关心 TFTP，
 *   他关心的是串口里那条 tftpboot 能不能跑起来。
 *
 * 范围（刻意收窄，与 v2.0.0 串口「Console 救急」的口径一致）：
 *   - 只做**读**（RRQ）。WRQ 一律回 ERROR —— 板子往本机写文件是绝不能开的口子。
 *   - 只服务**一个**文件：启动时指定，RRQ 名字对不上就回 File not found。
 *     不做目录浏览、不做通配。
 *   - 支持 U-Boot 会发的选项：blksize / windowsize / tsize / timeout。不回 OACK 的话，
 *     新版本 U-Boot 会认为协商失败并直接报错，现场表现是「固件在服务器上、
 *     板子就是拉不动」。
 *
 * 端口：U-Boot 的 tftpboot 默认只发到 69，所以默认 69。Windows 上非管理员
 * 也能绑 69（Linux 需要 CAP_NET_BIND_SERVICE）。
 */

const codec = createTftpPacketCodec({
  tftpClampBlockSizeNative,
  tftpClampWindowSizeNative,
  tftpDataPacketNative,
  tftpErrorPacketNative,
  tftpOackPacketNative,
  tftpParseRrqNative
})

export { localAddresses, resolveTftpIoMode, type TftpIoMode, type TftpIoStats, type TftpLogHandler }
export const { clampBlockSize, clampWindowSize, dataPacket, errorPacket, oackPacket, parseRrq } = codec

export class TftpServer {
  private socket: dgram.Socket | null = null
  private onLog: TftpLogHandler | null = null
  private transfer: Transfer | null = null
  /**
   * 传输代次。beginTransfer 里有两个 await（开文件、绑端口），
   * 期间可能又来一个 RRQ 或者用户点了停止 —— 那时代次已经变了，
   * 这次启动必须自己收尾退出，否则会覆盖 this.transfer 把上一份 FD/UDP/定时器漏掉。
   */
  private transferGen = 0
  private dir: string | null = null
  private file: string | null = null
  private filePath: string | null = null
  private fileSize = 0
  private port = 69
  private transferred = 0
  private client: string | null = null
  private lastIoStats: TftpIoStats | null = null
  private readonly sessionHooks: TransferSessionHooks = {
    codec,
    getFileName: () => this.file,
    getFileSize: () => this.fileSize,
    isCurrent: (transfer) => this.transfer === transfer,
    setTransferred: (bytes) => {
      this.transferred = bytes
    },
    captureStats: (stats) => {
      this.lastIoStats = stats
    },
    closeTransfer: (reason) => this.closeTransfer(reason),
    log: (level, message) => this.log(level, message)
  }

  setLogHandler(cb: TftpLogHandler | null): void {
    this.onLog = cb
  }

  state(): TftpServerState {
    return {
      running: this.socket !== null,
      port: this.port,
      dir: this.dir,
      file: this.file,
      addresses: localAddresses(),
      client: this.client,
      transferred: this.transferred,
      total: this.fileSize
    }
  }

  /** 基准脚本读取最近一次传输的实际 I/O 次数；业务 UI 不依赖它。 */
  ioStats(): TftpIoStats | null {
    return this.lastIoStats ? { ...this.lastIoStats } : null
  }

  /**
   * 起服务。filePath 是固件绝对路径，对外提供的文件名取 basename。
   *
   * 重复调用（已启动、参数不同）会先停旧的再起新的：串口引导条上用户换一次
   * 固件就该生效，不该要求他先点停止。
   */
  async start(filePath: string, port = 69): Promise<TftpServerState> {
    const abs = resolve(filePath)
    const stat = await fs.stat(abs)
    if (!stat.isFile()) throw new Error(`不是一个文件：${abs}`)
    if (stat.size === 0) throw new Error('固件文件是空的')

    if (this.socket) this.stop()

    this.dir = dirname(abs)
    this.file = basename(abs)
    this.filePath = abs
    this.fileSize = stat.size
    this.transferred = 0
    this.client = null
    this.lastIoStats = null
    this.port = port

    const socket = dgram.createSocket({ type: 'udp4' })
    await new Promise<void>((resolveBind, rejectBind) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        socket.removeListener('listening', onListening)
        rejectBind(
          new Error(
            err.code === 'EADDRINUSE'
              ? `端口 ${port} 已被占用（可能有别的 TFTP 工具正在运行），关掉它再试`
              : `TFTP 服务端启动失败：${err.message}`
          )
        )
      }
      const onListening = (): void => {
        socket.removeListener('error', onError)
        resolveBind()
      }
      socket.once('error', onError)
      socket.once('listening', onListening)
      socket.bind(port)
    }).catch((err: unknown) => {
      try {
        socket.close()
      } catch {
        // 没绑成功，忽略
      }
      this.dir = null
      this.file = null
      this.filePath = null
      this.fileSize = 0
      throw err
    })

    this.port = socket.address().port
    this.socket = socket
    socket.on('message', (msg, rinfo) => this.handleRequest(msg, rinfo))
    socket.on('error', (err) => {
      this.log('error', `TFTP 服务端错误：${err.message}`)
      this.stop()
    })

    const ips = localAddresses()
    this.log(
      'info',
      `TFTP 已启动：${ips.length ? ips.join(' / ') : '未检测到可用网卡'}:${this.port} 提供 ${this.file}（${formatSize(this.fileSize)}）`
    )
    return this.state()
  }

  stop(): void {
    this.closeTransfer(null)
    const socket = this.socket
    this.socket = null
    if (socket) {
      try {
        socket.close()
      } catch {
        // 已关
      }
      this.log('info', 'TFTP 已停止')
    }
    this.dir = null
    this.file = null
    this.filePath = null
    this.fileSize = 0
    this.transferred = 0
    this.client = null
  }

  /* ---------------------------------------------------------------- *
   *  请求处理
   * ---------------------------------------------------------------- */

  private handleRequest(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    const socket = this.socket
    if (!socket || msg.length < 4) return
    const opcode = msg.readUInt16BE(0)

    if (opcode === OP_WRQ) {
      socket.send(errorPacket(ERR_ACCESS, 'Server is read-only'), rinfo.port, rinfo.address)
      this.log('error', `拒绝了来自 ${rinfo.address} 的写请求（只读）`)
      return
    }
    if (opcode !== OP_RRQ) {
      socket.send(errorPacket(ERR_ILLEGAL, 'Illegal TFTP operation'), rinfo.port, rinfo.address)
      return
    }

    const req = parseRrq(msg.subarray(2))
    if (!req) {
      socket.send(errorPacket(ERR_ILLEGAL, 'Malformed request'), rinfo.port, rinfo.address)
      return
    }

    const asked = basename(req.filename.replace(/\\/g, '/'))
    if (!this.filePath || !this.file || asked.toLowerCase() !== this.file.toLowerCase()) {
      socket.send(errorPacket(ERR_NOT_FOUND, 'File not found'), rinfo.port, rinfo.address)
      this.log('error', `${rinfo.address} 请求了 ${asked}，当前提供的是 ${this.file ?? '（无）'}`)
      return
    }

    /*
     * 同一时刻只跑一个传输：U-Boot 重试会再发 RRQ，旧的直接丢掉。
     *
     * 但「谁都能抢占」是个拒绝服务面：局域网里任意一台机器只要发出同名 RRQ，
     * 就能把正在刷机的那次传输关掉 —— 板子那边表现为「拉了一半突然没数据」。
     * 所以只让同一个对端抢占（U-Boot 自己重试就是这个来源），别人请求一律忽略。
     * 判断用 transfer.address（传输一开始就固定的板子 IP），不看 this.client，
     * 因为后者带了端口，U-Boot 每次重试的源端口都可能是新的。
     */
    if (this.transfer && this.transfer.address !== rinfo.address) {
      socket.send(errorPacket(ERR_ACCESS, 'Transfer in progress'), rinfo.port, rinfo.address)
      this.log(
        'error',
        '忽略了 ' + rinfo.address + ' 的请求：正在为 ' + this.transfer.address + ' 传输 ' + String(this.file)
      )
      return
    }
    this.closeTransfer('新的请求到达，放弃旧传输')

    const blockSize = clampBlockSize(req.options.get('blksize'))
    const windowSize = clampWindowSize(req.options.get('windowsize'))
    const accepted: Array<[string, string]> = []
    if (req.options.has('blksize')) accepted.push(['blksize', String(blockSize)])
    if (req.options.has('windowsize')) accepted.push(['windowsize', String(windowSize)])
    if (req.options.has('tsize')) accepted.push(['tsize', String(this.fileSize)])
    if (req.options.has('timeout')) accepted.push(['timeout', String(RETRY_TIMEOUT_MS / 1000)])

    this.client = `${rinfo.address}:${rinfo.port}`
    this.transferred = 0
    void this.beginTransfer(rinfo, blockSize, windowSize, accepted.length > 0 ? accepted : null)
  }

  private async beginTransfer(
    rinfo: dgram.RemoteInfo,
    blockSize: number,
    windowSize: number,
    accepted: Array<[string, string]> | null
  ): Promise<void> {
    const filePath = this.filePath
    if (!filePath) return
    const gen = ++this.transferGen
    const size = this.fileSize

    let handle: fs.FileHandle
    try {
      handle = await fs.open(filePath, 'r')
    } catch (err) {
      this.log('error', `打开固件失败：${err instanceof Error ? err.message : String(err)}`)
      return
    }
    // 开文件期间又来了新的 RRQ / 用户停止：这份句柄没人接手，自己关掉
    if (gen !== this.transferGen) {
      void handle.close().catch(() => {})
      return
    }

    /*
     * 每个传输用新的 UDP socket（RFC 1350 的 TID 规则）。
     * 复用 69 那个 socket 也能发出去，但 U-Boot 会校验回包来源端口 ——
     * 从 69 发回去的数据包它当作「不是我等的那个 TID」直接丢掉，表现是
     * 「服务器日志显示已发送、板子一直在重试」。
     */
    const socket = dgram.createSocket({ type: 'udp4' })
    const bound = await new Promise<boolean>((resolveBind) => {
      const onError = (err: Error): void => {
        socket.removeListener('listening', onListening)
        this.log('error', `无法建立传输通道：${err.message}`)
        resolveBind(false)
      }
      const onListening = (): void => {
        socket.removeListener('error', onError)
        resolveBind(true)
      }
      socket.once('error', onError)
      socket.once('listening', onListening)
      socket.bind(0)
    })
    if (!bound) {
      try {
        socket.close()
      } catch {
        // 已关
      }
      void handle.close().catch(() => {})
      return
    }
    if (gen !== this.transferGen) {
      void handle.close().catch(() => {})
      try {
        socket.close()
      } catch {
        // 已关
      }
      return
    }

    const transfer = createTransfer(socket, rinfo, handle, size, blockSize, accepted !== null, windowSize)
    this.transfer = transfer
    this.transferred = 0

    socket.on('message', (msg, from) => handleTransferMessage(transfer, msg, from, this.sessionHooks))
    socket.on('error', (err) => {
      // 已被新一轮传输替换掉的旧 socket 迟到的 error 不能把新传输关掉
      if (transfer.closed || this.transfer !== transfer) return
      this.log('error', `TFTP 传输错误：${err.message}`)
      this.closeTransfer('传输出错')
    })

    this.log(
      'info',
      `U-Boot 开始拉取固件：${this.file} → ${rinfo.address}:${rinfo.port}（块大小 ${blockSize}）`
    )

    if (accepted) {
      sendPacket(transfer, oackPacket(accepted), this.sessionHooks)
    } else {
      void fillWindow(transfer, this.sessionHooks)
    }
  }

  private closeTransfer(reason: string | null): void {
    // 在途的 beginTransfer 一律作废（它会在每个 await 之后自查代次）
    this.transferGen += 1
    const t = this.transfer
    if (!t) return
    this.lastIoStats = snapshotTransferStats(t)
    this.transfer = null
    t.closed = true
    if (t.timer) clearTimeout(t.timer)
    try {
      t.socket.close()
    } catch {
      // 已关
    }
    void t.handle.close().catch(() => {})
    if (reason) this.log('info', `传输结束：${reason}`)
  }

  private log(level: TftpLogEvent['level'], message: string): void {
    this.onLog?.({ level, message, at: Date.now() })
  }
}

/** 单例：主进程同时只会刷一块板子，不需要多个实例 */
export const tftpServer = new TftpServer()
