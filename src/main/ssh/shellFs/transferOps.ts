import { closeSync, createReadStream, openSync, promises as fs, statSync, unlinkSync, writeSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { TransferCancelledError } from '../sftp/errors'
import { checkSize } from '../fileIntegrity'
import { commitShellFile, shellSize } from './fileCommit'
import type { Client } from 'ssh2'
import type { ChannelHandle } from './channelExec'
import { cleanupQuiet, execChannel, TRANSFER_TIMEOUT_MS } from './channelExec'
import { shQuote } from './pathSafety'

const UPLOAD_CHUNK_BYTES = 64 * 1024

export interface ShellTransferHooks {
  commit?: (rename: () => Promise<void>) => Promise<void>
  isPaused: () => boolean
  isCancelled: () => boolean
  waitIfPaused: () => Promise<void>
  onProgress: (transferred: number, total: number) => void
  registerStream?: (ctrl: { pause: () => void; resume: () => void; abort: () => void }) => void
}

async function commitFile(hooks: ShellTransferHooks, rename: () => Promise<void>): Promise<void> {
  if (hooks.commit) return hooks.commit(rename)
  if (hooks.isPaused()) await hooks.waitIfPaused()
  if (hooks.isCancelled()) throw new TransferCancelledError()
  await rename()
}

/** 远端收到 EOF 也可能是本地读失败。单独校验临时文件后才允许改名。 */
export async function shellUploadFile(
  client: Client,
  localPath: string,
  remotePath: string,
  hooks: ShellTransferHooks
): Promise<void> {
  const stat = statSync(localPath)
  const total = stat.size
  const part = `${remotePath}.${randomUUID()}.swb-part`
  const command = 'cat > ' + shQuote(part)
  let sent = 0
  hooks.onProgress(sent, total)
  let cancelled = false
  /*
   * 用「盒子」而不是裸 let：feedError 只在下面的闭包里被赋值，TS 在闭包外
   * 会把它一直收窄成 null，报错文案那行拼字符串时就被判成 never。
   * 属性访问不会被跨语句收窄，运行时语义完全一样。
   */
  const feedState: { error: string | null } = { error: null }

  const feed = async (h: ChannelHandle): Promise<void> => {
    const rs = createReadStream(localPath, { highWaterMark: UPLOAD_CHUNK_BYTES })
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

    if (cancelled || feedState.error !== null) {
      h.close()
      return
    }
    h.end()
  }

  let feedDone: Promise<void> = Promise.resolve()
  try {
    const result = await execChannel(client, command, {
      timeoutMs: TRANSFER_TIMEOUT_MS,
      onChannel: (h) => {
        hooks.registerStream?.({ pause: h.pause, resume: h.resume, abort: h.close })
      },
      onStdin: (h) => {
        feedDone = feed(h)
      }
    })
    await feedDone
    if (cancelled || hooks.isCancelled()) throw new TransferCancelledError()
    if (result.code !== 0 || feedState.error !== null) {
      throw new Error('上传失败：' + (result.stderr || feedState.error || 'exit ' + String(result.code)))
    }
    checkSize(sent, total)
    const stored = await shellSize(client, part)
    hooks.onProgress(stored, total)
    checkSize(stored, total)
    if (hooks.isCancelled()) throw new TransferCancelledError()
    await commitShellFile(client, remotePath, part, (rename) => commitFile(hooks, rename))
  } catch (error) {
    await cleanupQuiet(client, 'rm -f -- ' + shQuote(part))
    throw error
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
  const total = await shellSize(client, remotePath)
  hooks.onProgress(0, total)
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
    closeSync(fd)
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
          let offset = 0
          while (offset < chunk.length) {
            const count = writeSync(fd, chunk, offset, chunk.length - offset)
            if (!count) throw new Error('本地文件写入未取得进展')
            offset += count
            written += count
          }
        } catch (e) {
          failState.write = e instanceof Error ? e.message : String(e)
          cancelled = true
          ctrl?.abort()
          return
        }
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
      throw new Error('下载失败：写入本地文件出错（' + String(failState.write) + '）')
    }
    if (cancelled || hooks.isCancelled()) {
      throw new TransferCancelledError()
    }
    if (result.code !== 0) {
      throw new Error('下载失败：' + (result.stderr || 'exit ' + String(result.code)))
    }

    closeFd()
    hooks.onProgress(written, total)
    checkSize(written, total)
    await commitFile(hooks, async () => {
      try {
        await fs.rename(partPath, localPath)
      } catch (e) {
        throw new Error(
          '下载失败：无法落盘到 ' + localPath + '（' + (e instanceof Error ? e.message : String(e)) + '）'
        )
      }
    })
  } catch (e) {
    try {
      closeFd()
    } catch {
      /* 保留最先发生的写入错误 */
    }
    try {
      unlinkSync(partPath)
    } catch {
      /* 可能已删除 */
    }
    throw e
  }
}
