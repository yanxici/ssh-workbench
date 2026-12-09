/**
 * 串口传输实现。
 *
 * 与 SSH 的差异（每一条都影响接口形状）：
 * - 没有「连接」概念，open 即占用端口，close 即释放；
 * - 没有终端尺寸，resize 是空操作；
 * - 没有服务端 locale，字符编码必须由连接配置决定（现场大量 GBK 设备）；
 * - 换行符由设备协议决定，不是固定 CR。
 *
 * 解码用 iconv-lite 的流式 decoder：串口分片到达时双字节汉字可能被切成两半，
 * 一次性 `iconv.decode(chunk)` 会在切点上产出替换字符，必须保留解码器状态。
 *
 * serialport 走 serialLoader 懒加载：原生模块加载失败时不能连累 SSH。
 */
import { loadIconv } from '../util/iconvLoader'
import type { SerialConfig } from '@shared/types'
import { normalizeBaudRate } from '@shared/serialBaud'
import { normalizeCharDelayMs, normalizeLineDelayMs } from '@shared/serialTiming'
import type { Transport, TransportEvents, TransportOpenOptions } from './types'
import { loadSerialport } from './serialLoader'
import { NativeSerialPortAdapter, type SerialPortLike } from './nativeSerialPort'
import {
  applyNewline,
  makeDecoder,
  makeEncoder,
  normalizeInboundNewlines,
  type StreamDecoder
} from './serial/codec'
import { SerialWritePacer } from './serial/pacer'

export { applyNewline, normalizeInboundNewlines, type StreamDecoder }

export interface SerialTransportOptions {
  config: SerialConfig
  /**
   * 端口实例工厂（测试注入点）。
   *
   * 生产环境不传，走 serialLoader 里的真实 SerialPort。测试里换成假端口，
   * 才能验证 DTR 脉冲时序、打开失败的错误收敛这些「只在真实端口上才发生」
   * 的行为 —— 否则这类逻辑只能靠人工插拔设备验，等于没有回归保护。
   */
  portFactory?: (config: SerialConfig) => SerialPortLike
}

/** 造真实的串口实例（参数映射集中在这里，改一处即可） */
function createRealPort(cfg: SerialConfig): SerialPortLike {
  try {
    if (cfg.stopBits !== 1.5 && cfg.parity !== 'mark' && cfg.parity !== 'space') {
      return new NativeSerialPortAdapter(cfg)
    }
  } catch {
    // 原生核心不可用时继续走 npm serialport
  }
  const { SerialPort: Ctor } = loadSerialport()
  return new Ctor({
    path: cfg.path,
    baudRate: cfg.baudRate,
    dataBits: cfg.dataBits,
    stopBits: cfg.stopBits,
    parity: cfg.parity,
    // rtscts：硬件流控；xon/xoff：软件流控。两者互斥
    rtscts: cfg.flowControl === 'hardware',
    xon: cfg.flowControl === 'software',
    xoff: cfg.flowControl === 'software',
    // 打开动作由下面的 port.open 显式触发，便于把错误收成一次 reject
    autoOpen: false
  }) as unknown as SerialPortLike
}

export class SerialTransport implements Transport {
  readonly kind = 'serial' as const

  private readonly config: SerialConfig
  private readonly events: TransportEvents
  private readonly portFactory?: (config: SerialConfig) => SerialPortLike
  private port?: SerialPortLike
  private dec: StreamDecoder
  private opened = false
  /** 本实现主动 close()：之后的端口事件不再上报 */
  private closing = false
  private readonly pacer: SerialWritePacer
  /** 上一帧的最后一个字符是不是 CR（跨帧判断 CRLF 用，见 normalizeInboundNewlines） */
  private lastWasCR = false

  constructor(options: SerialTransportOptions, events: TransportEvents) {
    this.config = options.config
    this.events = events
    this.portFactory = options.portFactory
    this.dec = makeDecoder(options.config.charset, loadIconv)
    const encodeText = makeEncoder(options.config.charset, loadIconv)
    // 构造函数里就收敛一次：串口参数在会话存续期间不会变（改参数即重连），
    // 每个字符都重新解析一遍配置纯属浪费
    const charDelayMs = normalizeCharDelayMs(options.config.charDelayMs)
    const lineDelayMs = normalizeLineDelayMs(options.config.lineDelayMs)
    this.pacer = new SerialWritePacer(charDelayMs, lineDelayMs, {
      canWrite: () => Boolean(this.port && !this.closing && this.port.isOpen),
      writeRaw: (chunk) => this.port?.write(chunk),
      encodeText
    })
  }

  async open(_opts: TransportOpenOptions): Promise<void> {
    if (this.opened) throw new Error('传输层已打开')
    const cfg = this.config
    if (!cfg.path) throw new Error('未选择串口')

    const port = this.portFactory ? this.portFactory(cfg) : createRealPort(cfg)

    if (this.closing) {
      port.close(() => {})
      throw new Error('会话已关闭')
    }

    this.port = port
    this.opened = true
    // 每次打开都是一条新的字节流：上一条连接末尾残留的 CR 不该影响这一条的首帧
    this.lastWasCR = false

    port.on('data', (chunk: Buffer) => {
      if (this.closing) return
      // 文本走归一（补 CR），raw 原样透传：ZMODEM 帧与二进制协议靠 raw 判帧，
      // 改动一个字节 CRC 就废了，所以两者必须分开走
      const inbound = normalizeInboundNewlines(this.dec.decode(chunk), this.lastWasCR)
      this.lastWasCR = inbound.lastWasCR
      this.events.onData(chunk, inbound.text)
    })
    port.on('error', (err: Error) => this.handleClosed(err))
    port.on('close', () => this.handleClosed())

    await new Promise<void>((resolve, reject) => {
      port.open((err) => (err ? reject(err) : resolve()))
    })

    /*
     * 打开是异步的，期间用户可能关了标签。旧实现只在 open 之前查了一次
     * closing —— 关闭发生在 open 等待中时，句柄已经开好却没人释放：
     * Windows 上 COM 口从此永久占用，直到退出整个程序。
     * 这里补一次检查，失败路径也保证把端口关掉。
     */
    if (this.closing) {
      this.releasePort(port)
      throw new Error('会话已关闭')
    }

    if (this.config.autoReset) await this.pulseDtr()
  }

  write(data: string): void {
    if (!this.port || this.closing || !this.port.isOpen) return
    const payload = applyNewline(data, this.config.newline)
    this.pacer.writeText(payload)
  }

  writeBytes(data: Buffer): void {
    if (!this.port || this.closing || !this.port.isOpen) return
    this.pacer.writeBytes(data)
  }

  /** 串口没有终端尺寸：显式空实现，避免调用方以为它生效了 */
  resize(_cols: number, _rows: number): void {
    /* no-op */
  }

  /**
   * 在线切换波特率，不重开端口。
   *
   * 为什么需要它：设备的两个阶段常常跑不同速率 —— 7628 的 U-Boot 是 57600，
   * 进了系统变成 115200；ESP 系列的 ROM 是 74880，应用是 115200。
   * 以前只能「断开 → 改连接配置 → 重连」，中间那几秒的输出全丢，
   * 而恰恰是启动日志最值钱。
   *
   * 用 `port.update({ baudRate })` 而不是 close + new：serialport 的 update
   * 只改驱动里的 termios / DCB，不碰 DTR/RTS，也不释放句柄 —— 重开端口会在
   * Windows 上重新枚举一次设备，等于拔插，可能触发自动下载电路。
   *
   * 返回实际生效的值（收敛后的），让界面显示与驱动一致。
   */
  async setBaudRate(baudRate: number): Promise<number> {
    const port = this.port
    if (!port || this.closing || !port.isOpen) throw new Error('串口未打开，无法切换波特率')
    if (typeof port.update !== 'function') throw new Error('当前串口驱动不支持在线改波特率')
    const update = port.update
    const next = normalizeBaudRate(baudRate, this.config.baudRate)
    await new Promise<void>((resolve, reject) => {
      update.call(port, { baudRate: next }, (err) => (err ? reject(err) : resolve()))
    })
    // 记到 config 上：传输层后续若被重建（拔插恢复），用的是最后生效的速率
    this.config.baudRate = next
    return next
  }

  /**
   * 发一个 BREAK：TX 保持逻辑 0 一段时间。
   *
   * 为什么它是「有些场景的唯一手段」：不少 bootloader 与交换机 / 路由器的
   * 串口控制台用 BREAK 作为「打断自动启动、进维护模式」的信号，
   * 没有任何字节序列能替代 —— 它不是一个字符，是物理层上把线路拉低。
   * minicom 是 Ctrl+A F、picocom 是发送 break 命令，本工具此前只能换一个工具去做。
   *
   * 时长默认 250ms：短于 100ms 有些 UART 收不到（接收端要把这段低电平
   * 当帧错误累积），长于 2 秒对端可能已经在重启了。这里夹在 50..2000。
   */
  async sendBreak(durationMs = 250): Promise<void> {
    const port = this.port
    if (!port || this.closing || !port.isOpen) throw new Error('串口未打开，无法发送 BREAK')
    const hold = Math.min(Math.max(Math.floor(Number(durationMs) || 250), 50), 2000)
    let failure: Error | undefined
    await new Promise<void>((resolve) => {
      port.set({ brk: true }, (err) => {
        if (err) failure = err
        resolve()
      })
    })
    await new Promise((r) => setTimeout(r, hold))
    // 无论拉低是否报错都要尝试释放：卡在 brk 状态等于把 TX 钉死在地上
    await new Promise<void>((resolve) => {
      port.set({ brk: false }, (err) => {
        if (err && !failure) failure = err
        resolve()
      })
    })
    if (failure) throw failure
  }

  close(): void {
    if (this.closing) return
    this.closing = true
    this.pacer.reset()
    this.flushDecoder()
    const port = this.port
    this.port = undefined
    if (!port) return
    this.releasePort(port)
  }

  /**
   * 关流前把解码器里剩下的半截吐出来。
   *
   * 流式解码器会把「还没凑齐的多字节字符」留在内部；不 flush 就直接废弃，
   * 设备最后打印的半个汉字会永久丢失。更糟的是同实例被复用（测试注入）时，
   * 旧尾巴会与下一条连接的首帧拼在一起，变成一串乱码。
   */
  private flushDecoder(): void {
    try {
      const tail = this.dec.flush()
      if (tail) {
        const inbound = normalizeInboundNewlines(tail, this.lastWasCR)
        this.lastWasCR = inbound.lastWasCR
        this.events.onData(Buffer.alloc(0), inbound.text)
      }
    } catch {
      /* 解码器已释放时忽略 */
    }
  }

  /**
   * 拉一次 DTR 复位设备。
   *
   * 时序参照 esptool 的经典自动复位：DTR 拉低 → 短暂保持 → 释放。
   * 只做 DTR，不碰 RTS —— RTS 常接 BOOT 引脚，同时拉会进下载模式而不是复位。
   */
  private async pulseDtr(): Promise<void> {
    const port = this.port
    if (!port) return
    try {
      await new Promise<void>((resolve) => port.set({ dtr: false }, () => resolve()))
      await new Promise((r) => setTimeout(r, 100))
      await new Promise<void>((resolve) => port.set({ dtr: true }, () => resolve()))
      await new Promise((r) => setTimeout(r, 50))
    } catch {
      // 个别 USB 转串口芯片不支持 set：不影响收发，静默跳过
    }
  }

  /** 关掉一个端口句柄，吞掉「已经关了」之类的错误 */
  private releasePort(port: SerialPortLike): void {
    try {
      if (port.isOpen) port.close(() => {})
    } catch {
      /* 端口已失效时忽略 */
    }
  }

  private handleClosed(err?: Error): void {
    if (this.closing) return
    this.closing = true
    this.pacer.reset()
    // 端口报错（拔线、驱动异常）时句柄仍被本进程持有：不主动 close
    // 就会一直占着 COM 口，用户重新插上也打不开，只能重启程序。
    const port = this.port
    this.port = undefined
    if (port) this.releasePort(port)
    // 拔线在 Windows 上表现为 error（EIO / "设备未就绪"），正常关闭则无 error。
    // 上层据此区分「设备掉了」与「对端关掉了」。
    this.events.onClose(err instanceof Error ? err : undefined)
  }
}
