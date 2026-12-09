import { closeSync, createReadStream, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import type { Client } from 'ssh2'
import type { ChannelHandle } from './channelExec'
import {
  cleanupQuiet,
  execChannel,
  SMALL_OP_TIMEOUT_MS,
  TRANSFER_TIMEOUT_MS
} from './channelExec'
import { shQuote } from './pathSafety'

const UPLOAD_CHUNK_BYTES = 64 * 1024
const CANCEL_MESSAGE = '传输已取消'

export interface ShellTransferHooks {
  isPaused: () => boolean
  isCancelled: () => boolean
  waitIfPaused: () => Promise<void>
  onProgress: (transferred: number, total: number) => void
  registerStream?: (ctrl: { pause: () => void; resume: () => void; abort: () => void }) => void
}

/**
 * 上传：cat > <part> && mv -f -- <part> <target>，边读边写并处理背压。
 *
 * 用 .swb-part 中转，保证远端永远看不到半截文件；取消走 rm -f 清理中转文件。
 */
export async function shellUploadFile(
  client: Client,
  localPath: string,
  remotePath: string,
  hooks: ShellTransferHooks
): Promise<void> {
  const stat = statSync(localPath)
  const total = stat.size
  const part = remotePath + '.swb-part'
  const command =
    'cat > ' + shQuote(part) + ' && mv -f -- ' + shQuote(part) + ' ' + shQuote(remotePath)

  let cancelled = false
  /*
   * 用「盒子」而不是裸 let：feedError 只在下面的闭包里被赋值，TS 在闭包外
   * 会把它一直收窄成 null，报错文案那行拼字符串时就被判成 never。
   * 属性访问不会被跨语句收窄，运行时语义完全一样。
   */
  const feedState: { error: string | null } = { error: null }

  const feed = async (h: ChannelHandle): Promise<void> => {
    const rs = createReadStream(localPath, { highWaterMark: UPLOAD_CHUNK_BYTES })
    let sent = 0
    try {
      for await (const chunk of rs) {
        if (hooks.isCancelled()) {
          cancelled = true
          break
        }
        if (!h.isOpen()) {
          feedState.error = '远端通道已关闭（对端命令已退出）'
          break
        }
        if (hooks.isPaused()) await hooks.waitIfPaused()
        // 暂停期间可能被取消：醒来必须重查，否则会接着把一个已取消的上传传完
        if (hooks.isCancelled()) {
          cancelled = true
          break
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        const ok = h.write(buf)
        sent += buf.length
        hooks.onProgress(sent, total)
        if (!ok) await h.waitDrain()
        if (hooks.isCancelled()) {
          cancelled = true
          break
        }
      }
    } catch (e) {
      feedState.error = e instanceof Error ? e.message : String(e)
    } finally {
      rs.destroy()
    }

    // 先算成布尔再判断：在这里直接判 feedError !== null 会让 TS 把后续
    // 分支里的 feedError 收窄成 null，后面报错文案就读不到了。
    const aborted = cancelled || feedState.error !== null
    if (aborted) {
      h.close()
      return
    }
    hooks.onProgress(total, total)
    h.end()
  }

  let feedDone: Promise<void> = Promise.resolve()
  const result = await execChannel(client, command, {
    timeoutMs: TRANSFER_TIMEOUT_MS,
    // 同下载侧：控制块要在通道一建好就可用，不能等 onStdin 的 setImmediate
    onChannel: (h) => {
      hooks.registerStream?.({
        pause: () => h.pause(),
        resume: () => h.resume(),
        abort: () => h.close()
      })
    },
    onStdin: (h) => {
      feedDone = feed(h)
    }
  })
  await feedDone

  if (cancelled) {
    await cleanupQuiet(client, 'rm -f -- ' + shQuote(part))
    throw new Error(CANCEL_MESSAGE + '：' + remotePath)
  }
  if (feedState.error !== null) {
    await cleanupQuiet(client, 'rm -f -- ' + shQuote(part))
    /*
     * 通道被对端关掉时，真正的死因在 stderr 里（没有权限 / 磁盘满 / 目标目录不存在），
     * 而 feedState.error 只是一句「远端通道已关闭（对端命令已退出）」的通用文案。
     * 先报 stderr，用户才知道该改什么。
     */
    const detail = result.code !== 0 && result.stderr ? result.stderr : feedState.error
    throw new Error('上传失败：' + detail)
  }
  if (result.code !== 0) {
    await cleanupQuiet(client, 'rm -f -- ' + shQuote(part))
    throw new Error('上传失败：' + (result.stderr || 'exit ' + String(result.code)))
  }
}

/**
 * 下载：先 wc -c 取大小，再 cat 流式写 <local>.part，退出码 0 才 rename。
 *
 * 取消或失败一律 unlink .part，绝不留下残缺文件冒充成功。
 */
export async function shellDownloadFile(
  client: Client,
  remotePath: string,
  localPath: string,
  hooks: ShellTransferHooks
): Promise<void> {
  const sizeRes = await execChannel(client, 'wc -c < ' + shQuote(remotePath), {
    timeoutMs: SMALL_OP_TIMEOUT_MS
  })
  if (sizeRes.code !== 0) {
    throw new Error('读取远端文件大小失败：' + (sizeRes.stderr || 'exit ' + String(sizeRes.code)))
  }
  const parsedTotal = Number(sizeRes.stdout.toString('utf8').trim())
  const total = Number.isFinite(parsedTotal) ? parsedTotal : 0

  const partPath = localPath + '.part'
  const fd = openSync(partPath, 'w')
  let written = 0
  let cancelled = false
  /*
   * fd 只能关一次。
   * 旧实现 rename 失败后 catch 会对已经关过的整数 fd 再 closeSync 一遍 ——
   * 那时这个号可能已经被别的 open 复用，等于把别人刚打开的文件关掉。
   */
  let closed = false
  const closeFd = (): void => {
    if (closed) return
    closed = true
    try {
      closeSync(fd)
    } catch {
      /* 已关闭 */
    }
  }
  /*
   * 写盘失败（磁盘满最常见）：不能在 'data' 回调里抛，那会变成未捕获异常。
   * 用盒子装而不是裸 let —— 只在闭包里赋值，TS 会在检查处把它收窄成 never。
   */
  const failState: { write: string | null } = { write: null }
  let ctrl: { pause: () => void; resume: () => void; abort: () => void } | null = null
  let paused = false

  try {
    const result = await execChannel(client, 'cat -- ' + shQuote(remotePath), {
      timeoutMs: TRANSFER_TIMEOUT_MS,
      onStdout: (chunk: Buffer) => {
        if (cancelled || failState.write !== null) return
        // 先查取消再落盘：避免已取消后仍写入多余字节并向 UI 回发 running 进度
        if (hooks.isCancelled()) {
          cancelled = true
          ctrl?.abort()
          return
        }
        try {
          writeSync(fd, chunk)
        } catch (e) {
          failState.write = e instanceof Error ? e.message : String(e)
          cancelled = true
          ctrl?.abort()
          return
        }
        written += chunk.length
        hooks.onProgress(written, total)
        if (hooks.isCancelled()) {
          cancelled = true
          // 取消要真的把远端 cat 停掉，否则它会一直被背压卡着不返回
          ctrl?.abort()
          return
        }
        if (hooks.isPaused() && !paused) {
          paused = true
          ctrl?.pause()
          void hooks.waitIfPaused().then(() => {
            paused = false
            /*
             * 醒来后必须重查取消：用户完全可能「刚按暂停，又按了取消」。
             * 旧实现只看进入时那个 cancelled，于是继续把远端数据恢复下载 ——
             * 界面显示已取消，文件还在长。
             */
            if (cancelled || hooks.isCancelled()) {
              cancelled = true
              ctrl?.abort()
              return
            }
            ctrl?.resume()
          })
        }
      },
      // 同步拿到 ctrl：首个 data 分块可能比 onStdin 的 setImmediate 还早到
      onChannel: (h) => {
        ctrl = {
          pause: () => h.pause(),
          resume: () => h.resume(),
          abort: () => {
            cancelled = true
            h.close()
          }
        }
        hooks.registerStream?.(ctrl)
        if (hooks.isCancelled()) {
          ctrl.abort()
        }
      }
    })

    if (failState.write !== null) {
      droppedPart(partPath, closeFd)
      throw new Error('下载失败：写入本地文件出错（' + String(failState.write) + '）')
    }
    if (cancelled || hooks.isCancelled()) {
      droppedPart(partPath, closeFd)
      throw new Error(CANCEL_MESSAGE + '：' + remotePath)
    }
    if (result.code !== 0) {
      droppedPart(partPath, closeFd)
      throw new Error('下载失败：' + (result.stderr || 'exit ' + String(result.code)))
    }

    closeFd()
    hooks.onProgress(written, total)
    try {
      renameSync(partPath, localPath)
    } catch (e) {
      try {
        unlinkSync(partPath)
      } catch {
        /* 忽略 */
      }
      throw new Error(
        '下载失败：无法落盘到 ' + localPath + '（' + (e instanceof Error ? e.message : String(e)) + '）'
      )
    }
  } catch (e) {
    closeFd()
    try {
      unlinkSync(partPath)
    } catch {
      /* 可能已删除 */
    }
    throw e
  }
}

/** 关闭句柄并删掉半截 .part，供下载失败/取消路径使用。 */
function droppedPart(partPath: string, close: () => void): void {
  close()
  try {
    unlinkSync(partPath)
  } catch {
    /* 忽略 */
  }
}
