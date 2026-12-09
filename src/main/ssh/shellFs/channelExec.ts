import type { Client, ClientChannel } from 'ssh2'

export const LIST_TIMEOUT_MS = 20_000
export const SMALL_OP_TIMEOUT_MS = 15_000
export const TRANSFER_TIMEOUT_MS = 10 * 60_000
const MIN_EXEC_TIMEOUT_MS = 2_000
const MAX_EXEC_TIMEOUT_MS = 15 * 60_000
const MAX_STDOUT_BYTES = 8 * 1024 * 1024
const STDERR_KEEP_BYTES = 8192
const DRAIN_TIMEOUT_MS = 5_000

export interface ExecResult {
  code: number | null
  stdout: Buffer
  stderr: string
}

/** 打开后的通道句柄：既能喂 stdin，也能控制通道（pause/resume/close）。 */
export interface ChannelHandle {
  write: (buf: Buffer) => boolean
  end: () => void
  close: () => void
  pause: () => void
  resume: () => void
  waitDrain: () => Promise<void>
  /** 通道是否还能写（对端已 close/error 后为 false） */
  isOpen: () => boolean
}

function makeHandle(ch: ClientChannel): ChannelHandle {
  /*
   * 通道死掉必须能被感知。
   * 旧实现只写不查：远端命令报错关闭后 feed() 还在闷头读整个本地文件，
   * 每 64 KB 因为 write 返回 false 就去 waitDrain 干等 5 秒 —— 10 MB 文件
   * 变成「假死」13 分钟，界面上就是一个永远不动的进度条。
   */
  let alive = true
  const die = (): void => {
    alive = false
  }
  ch.on('close', die)
  ch.on('error', die)
  return {
    write: (buf: Buffer): boolean => {
      try {
        return ch.write(buf)
      } catch {
        alive = false
        return false
      }
    },
    isOpen: (): boolean => alive,
    end: (): void => {
      try {
        ch.end()
      } catch {
        /* 通道已关闭，忽略 */
      }
    },
    close: (): void => {
      try {
        ch.close()
      } catch {
        /* 通道已关闭，忽略 */
      }
    },
    pause: (): void => {
      try {
        ch.pause()
      } catch {
        /* 忽略 */
      }
    },
    resume: (): void => {
      try {
        ch.resume()
      } catch {
        /* 忽略 */
      }
    },
    waitDrain: (): Promise<void> =>
      new Promise<void>((resolve) => {
        if (!alive) {
          resolve()
          return
        }
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          ch.removeListener('drain', finish)
          ch.removeListener('close', finish)
          ch.removeListener('error', finish)
          resolve()
        }
        const timer = setTimeout(finish, DRAIN_TIMEOUT_MS)
        timer.unref?.()
        ch.once('drain', finish)
        // 通道没了就不会再有 drain：立刻收工，别按 5 秒一块白等
        ch.once('close', finish)
        ch.once('error', finish)
      })
  }
}

/**
 * 执行一条远端命令，收集 stdout 原始字节。
 *
 * 与 exec.ts 的 execCollect 不同：这里收 Buffer（读文件、拉原始字节都不能先转字符串），
 * 并且可选地把通道句柄交给调用方去喂 stdin（上传 / 写入都靠它）。
 */
export function execChannel(
  client: Client,
  command: string,
  opts: {
    timeoutMs?: number
    maxStdout?: number
    /**
     * 通道建好的**同步**回调。
     *
     * onStdin 是 setImmediate 才调的（要让写入端先就绪），但下载侧
     * onStdout 里的 ctrl.abort/pause 需要在这之前就可用 —— 首个 data 分块
     * 完全可能早于那个 setImmediate 到达，那时 ctrl 还是 null，
     * 用户点取消就只是置了个标志，远端 cat 照样把整份文件推完。
     */
    onChannel?: (h: ChannelHandle) => void
    onStdin?: (h: ChannelHandle) => void
    onStdout?: (chunk: Buffer) => void
  } = {}
): Promise<ExecResult> {
  const timeoutMs = Math.min(
    Math.max(opts.timeoutMs ?? LIST_TIMEOUT_MS, MIN_EXEC_TIMEOUT_MS),
    MAX_EXEC_TIMEOUT_MS
  )
  const maxStdout = opts.maxStdout ?? MAX_STDOUT_BYTES

  return new Promise<ExecResult>((resolve, reject) => {
    let settled = false
    let stream: ClientChannel | null = null
    const chunks: Buffer[] = []
    let bytes = 0
    let stderr = ''

    const settle = (code: number | null, err?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err !== undefined) {
        reject(new Error(err))
        return
      }
      resolve({ code, stdout: Buffer.concat(chunks), stderr: stderr.trim() })
    }

    const timer = setTimeout(() => {
      try {
        stream?.close()
      } catch {
        /* 忽略 */
      }
      settle(null, '远端命令超时（' + String(timeoutMs) + 'ms）：' + command.slice(0, 96))
    }, timeoutMs)
    timer.unref?.()

    try {
      client.exec(command, (err, ch) => {
        if (err) {
          settle(null, '远端命令启动失败：' + err.message)
          return
        }
        stream = ch
        if (settled) {
          try {
            ch.close()
          } catch {
            /* 忽略 */
          }
          return
        }
        if (opts.onChannel) {
          try {
            opts.onChannel(makeHandle(ch))
          } catch {
            /* 回调自身出错不该影响传输 */
          }
        }
        ch.on('data', (chunk: Buffer) => {
          if (settled) return
          /*
           * 上限的两种生效方式：
           * - 不带 onStdout 时输出要攒进内存，默认上限必须生效，否则大文件直接 OOM；
           * - 带 onStdout 时是流式落盘（下载走这条），默认上限不能拿来卡 —— 调用方
           *   显式传了 maxStdout 才卡。
           * 旧实现把 `bytes += chunk.length` 写在 onStdout 的 return 之后，于是
           * 「onStdout + maxStdout 一起传」的调用点拿到一个静默失效的上限；今天没有
           * 这样的调用点，但这是个一碰就中的坑（下载若将来要限速/限额就会踩上）。
           */
          const capped = opts.onStdout === undefined || opts.maxStdout !== undefined
          if (capped) {
            bytes += chunk.length
            if (bytes > maxStdout) {
              try {
                ch.close()
              } catch {
                /* 忽略 */
              }
              settle(null, '远端输出超过上限（' + String(maxStdout) + ' 字节）')
              return
            }
          }
          if (opts.onStdout) {
            opts.onStdout(chunk)
            return
          }
          chunks.push(Buffer.from(chunk))
        })
        ch.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length >= STDERR_KEEP_BYTES) return
          stderr += chunk.toString('utf8')
        })
        ch.on('close', (code: number | null) => settle(code ?? null))
        ch.on('error', (e: Error) => settle(null, '远端命令出错：' + e.message))
        if (opts.onStdin) {
          // 推迟一拍再喂 stdin：部分环境（含测试桩）在 exec 回调返回后才把写入端准备好，
          // 同步写 + end 会落在「还不接受数据」的窗口里，通道永远等不到 close。
          const handle = makeHandle(ch)
          const feed = opts.onStdin
          setImmediate(() => {
            if (settled) return
            feed(handle)
          })
        }
      })
    } catch (e) {
      settle(null, e instanceof Error ? e.message : String(e))
    }
  })
}

/** 跑一条命令并要求退出码为 0，失败时把 stderr 原文带出来。 */
export async function runOrThrow(
  client: Client,
  command: string,
  timeoutMs: number,
  what: string
): Promise<ExecResult> {
  const r = await execChannel(client, command, { timeoutMs })
  if (r.code !== 0) {
    throw new Error(what + '失败：' + (r.stderr || 'exit ' + String(r.code)))
  }
  return r
}

/** 尽力而为的清理，失败不影响主流程。 */
export async function cleanupQuiet(client: Client, command: string): Promise<void> {
  try {
    await execChannel(client, command, { timeoutMs: SMALL_OP_TIMEOUT_MS })
  } catch {
    /* 清理失败不影响判定 */
  }
}
