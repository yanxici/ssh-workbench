import { isLineBreakAt, nextUnit } from './codec'

export interface SerialWritePacerHooks {
  canWrite: () => boolean
  writeRaw: (data: Buffer | string) => void
  encodeText: (text: string) => Buffer | string
}

/**
 * 串口发送节流器。
 *
 * 为什么是「字符队列 + 定时器」而不是 async 循环：Transport.write 的签名是
 * 同步的（见 types.ts 的说明：键盘输入必须保序，宁可同步阻塞）。改成异步写
 * 会让两个并发调用互相插队，串口上的命令就拼错了。这里 write 仍然立即返回，
 * 只是把字符推进队列，由 pump 按间隔逐个落到端口 —— 顺序由队列本身保证。
 */
export class SerialWritePacer {
  /**
   * 待发送队列。文本按「一个字符」为单位逐个落端口，二进制整块落。
   *
   * 为什么文本要拆成字符而不是整段写完：节流的意义就在字符之间留间隙，
   * 整段写下去等于没有延迟。队列里存整串 + 游标（cursor）而不是预先拆成
   * 字符数组，是为了让一次粘贴几千字符时不必先分配几千个元素的数组。
   */
  private queue: Array<{ kind: 'text'; data: string } | { kind: 'bytes'; data: Buffer }> = []
  /** 队首文本已发到的下标 */
  private cursor = 0
  /** 正在等待的定时器；有它就不重复排程 */
  private pumpTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly charDelayMs: number,
    private readonly lineDelayMs: number,
    private readonly hooks: SerialWritePacerHooks
  ) {}

  writeText(payload: string): void {
    // 没有配置延迟时保持原来的整段直发：多数连接不需要节流，
    // 走队列只会给键盘输入平白加一层定时器
    if (this.charDelayMs === 0 && this.lineDelayMs === 0 && this.queue.length === 0) {
      this.hooks.writeRaw(this.hooks.encodeText(payload))
      return
    }
    this.queue.push({ kind: 'text', data: payload })
    this.pump()
  }

  writeBytes(data: Buffer): void {
    /*
     * 二进制帧不逐字节节流：ZMODEM 之类的协议靠连续字节流判帧头，
     * 在两个字节之间插几十毫秒等于把协议拆散。它只保证「排在已排队的文本之后」，
     * 因为文本队列里可能正卡着一条还没发完的命令。
     */
    if (this.queue.length === 0) {
      this.hooks.writeRaw(data)
      return
    }
    this.queue.push({ kind: 'bytes', data })
    this.pump()
  }

  /** 清掉待发送内容：端口没了，留着队列只会让下次 pump 撞到已失效的 port */
  reset(): void {
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer)
      this.pumpTimer = undefined
    }
    this.queue.length = 0
    this.cursor = 0
  }

  /**
   * 按配置的节奏把队列里的内容落到端口。
   *
   * 每次只发一个字符就返回（除非间隔是 0，那就继续循环），让出事件循环 ——
   * 一次性把几 KB 塞进 setTimeout 回调会让主进程在粘贴长命令时卡顿，
   * 而串口本身的速率远低于此，攒着发也没有任何收益。
   */
  private pump(): void {
    if (this.pumpTimer) return
    if (!this.hooks.canWrite()) {
      this.queue.length = 0
      return
    }

    while (this.queue.length > 0) {
      const head = this.queue[0]

      if (head.kind === 'bytes') {
        this.hooks.writeRaw(head.data)
        this.queue.shift()
        // 二进制块之后不需要字符间隔（协议帧已经整块交给驱动），
        // 但若用户在等下一段文本，字符间隔照样生效
        if (this.charDelayMs > 0 && this.waitThen(this.charDelayMs)) return
        continue
      }

      const at = this.cursor
      const { head: ch, size } = nextUnit(head.data, at)
      this.hooks.writeRaw(this.hooks.encodeText(ch))
      this.cursor += size
      if (this.cursor >= head.data.length) {
        this.queue.shift()
        this.cursor = 0
      }

      /*
       * 换行处用行间延迟，其余字符用字符间隔；两个都配了时取较大的那个。
       *
       * 为什么取 max 而不是相加："每字符 5ms + 换行后 200ms" 的意图是
       * 「这一行发完后停 200ms 等设备回 OK」，不是 205ms。相加会让用户
       * 按 200 试出来的值在加了字符间隔之后莫名其妙变慢。
       */
      const delay = isLineBreakAt(head.data, at)
        ? Math.max(this.lineDelayMs, this.charDelayMs)
        : this.charDelayMs
      if (delay > 0 && this.waitThen(delay)) return
    }
  }

  /**
   * 排一次定时器后继续 pump。
   *
   * 返回 true 表示真的排上了 —— 调用方必须立刻返回，把控制权交回事件循环；
   * 队列已空时返回 false，调用方可以接着跑完 while（不会留下空转的定时器）。
   */
  private waitThen(ms: number): boolean {
    if (this.queue.length === 0) return false
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = undefined
      this.pump()
    }, ms)
    return true
  }
}
