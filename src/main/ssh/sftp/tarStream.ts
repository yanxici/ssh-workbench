import { PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import type { Client, ClientChannel } from 'ssh2'
import { execCollect } from '../exec'
import { shQuote } from '../shellFs/pathSafety'
import { GZIP_UNSAFE_PATH_CHARS, UPLOAD_FILE_LIMIT } from './constants'
import { TransferCancelledError } from './errors'
import { packTar, scanEntries, TarUnavailableError, type UploadTree } from './tarCodec'
import { EmptyTarError, TarExtractor } from './tarExtractor'
import { checkpoint, eventOf, makeReporter, wake } from './transferHelpers'
import type { ProgressHandler, TransferControl } from './types'

export { TarUnavailableError }

interface TarCaps {
  tar: boolean
  gzip: boolean
}

const caps = new WeakMap<Client, TarCaps>()
const probe = `t=0; g=0; command -v tar >/dev/null 2>&1 && t=1; command -v gzip >/dev/null 2>&1 && gzip -1 -c </dev/null >/dev/null 2>&1 && g=1; printf '%s %s\\n' "$t" "$g"`

export async function probeTarCaps(client: Client, ctl?: TransferControl): Promise<TarCaps> {
  const cached = caps.get(client)
  if (cached) return cached
  const result = await execCollect(client, probe, 10000, ctl && {
    cancelled: ctl.cancelled,
    onCancel: cancel => {
      ctl.abortStream = cancel
      return () => { ctl.abortStream = undefined }
    }
  }, 128)
  if (result.status === 'cancelled') throw new TransferCancelledError()
  const output = result.status === 'done' && result.exitCode === 0 ? result.stdout.trim() : ''
  const value = { tar: /^1 [01]$/.test(output), gzip: output === '1 1' }
  // 仅远端命令确实执行完毕时缓存结果，避免瞬时 timeout/error 永久锁死当前连接
  if (result.status === 'done') caps.set(client, value)
  return value
}

// fd 3 保留二进制 stdout，fd 4 汇总左右两侧退出码，兼容 POSIX sh / dash / BusyBox ash。
// 整体包在 { ...; } 中，确保外层 `mkdir -p && pipeCommand(...)` 不会吞掉 mkdir 的退出码。
export function pipeCommand(left: string, right: string): string {
  return (
    `{ exec 3>&1 && st=$( ( ( (${left}) 4>&-; printf 'L=%s\\n' "$?" >&4 ) | ` +
    `( (${right}) 4>&- >&3; printf 'R=%s\\n' "$?" >&4 ) ) 4>&1 ) && ` +
    'l=${st#*L=} && l=${l%%[!0-9]*} && r=${st#*R=} && r=${r%%[!0-9]*} && ' +
    'if [ "${r:-1}" -ne 0 ]; then exit "${r:-1}"; else exit "${l:-1}"; fi; }'
  )
}

function openChannel(
  client: Client, command: string, ctl: TransferControl,
  start: (channel: ClientChannel) => Promise<void>
): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false
    const fail = (err: Error): void => {
      done = true
      clearTimeout(timer)
      reject(err)
    }
    const timer = setTimeout(() => fail(new TarUnavailableError('tar exec 超时')), 10000)
    ctl.abortStream = () => fail(new TransferCancelledError())
    try {
      client.exec(command, (err, channel) => {
        if (err) return fail(new TarUnavailableError(err.message))
        if (done) return channel.destroy()
        clearTimeout(timer)
        done = true
        resolve(start(channel))
      })
    } catch (err) {
      fail(new TarUnavailableError(String(err)))
    }
  })
}

function startupFailure(code: number | null, stderr: string): boolean {
  return code === 127 || /(?:unrecognized|unknown|illegal|invalid) option|usage: tar/i.test(stderr)
}

async function exchange(
  client: Client,
  ctl: TransferControl,
  command: string,
  upload: boolean,
  pump: (stream: PassThrough) => Promise<void>
): Promise<void> {
  await checkpoint(ctl)
  const stream = new PassThrough()
  let channel: ClientChannel | undefined
  let transferred = 0
  let exitCode: number | null = null
  let stderr = ''
  let remoteError: Error | undefined
  try {
    await openChannel(client, command, ctl, async ch => {
      channel = ch
      const exit = new Promise<void>((resolve, reject) => {
        const fail = (err: Error): void => {
          remoteError = err
          stream.destroy(err)
          reject(err)
        }
        ch.stderr.on('data', (buf: Buffer) => {
          if (stderr.length < 4096) stderr += buf.toString()
        })
        ch.on('error', fail)
        ch.once('close', (code: number | null) => {
          exitCode = code
          if (!upload && code != null) {
            if (!ch.readableEnded && !ch.readableLength && !transferred) stream.end()
            return resolve()
          }
          if (code === 0) {
            if (!stream.readableEnded) return fail(new Error('tar 上传提前结束'))
            return resolve()
          }
          const message = stderr.trim() || `tar exit ${code}`
          if (startupFailure(code, stderr) || (code != null && !transferred)) {
            fail(new TarUnavailableError(message))
          } else fail(new Error(message))
        })
        ctl.abortStream = () => {
          ctl.cancelled = true
          wake(ctl)
          fail(new TransferCancelledError())
          ch.destroy()
        }
      })
      stream.on('error', () => undefined)
      if (upload) {
        ch.resume()
        stream.pipe(ch)
        stream.on('data', (buf: Buffer) => { transferred += buf.length })
      } else {
        ch.pipe(stream)
        ch.on('data', (buf: Buffer) => { transferred += buf.length })
      }
      const work = pump(stream)
      if (ctl.cancelled) ctl.abortStream?.()
      try {
        await Promise.all([exit, work])
      } catch (err) {
        // 空 stdout 可能先于 SSH close 到达，需要等退出码才能区分启动失败与截断。
        if (!upload && (ch.readableEnded || exitCode != null) && !remoteError) {
          await exit
          if (exitCode !== 0 && (!transferred || err instanceof EmptyTarError ||
              startupFailure(exitCode, stderr))) {
            throw new TarUnavailableError(stderr.trim() || `tar exit ${exitCode}`)
          }
        }
        stream.destroy()
        await work.catch(() => undefined)
        throw remoteError ?? err
      }
      if (exitCode !== 0) {
        const message = stderr.trim() || `tar exit ${exitCode}`
        // 下载阶段此时尚未 commit 且临时目录会在 finally 清理，可安全回退 SFTP 逐文件下载并报告单文件错误。
        throw !upload ? new TarUnavailableError(message) : new Error(message)
      }
    })
  } catch (err) {
    channel?.destroy()
    if (ctl.cancelled) throw new TransferCancelledError()
    throw err
  } finally {
    ctl.abortStream = undefined
  }
}

function reporter(ctl: TransferControl, taskId: string, emit: ProgressHandler, total: number) {
  ctl.unit = 'bytes'
  ctl.total = total
  ctl.transferred = 0
  const { report } = makeReporter(ctl, taskId, emit)
  report(true)
  return (bytes: number): void => {
    ctl.transferred += bytes
    report(bytes === 0)
  }
}

export async function uploadFolderTar(
  client: Client, ctl: TransferControl, taskId: string, emit: ProgressHandler,
  remoteDir: string, tree: UploadTree, gzip: boolean
): Promise<void> {
  const entries = await scanEntries(ctl, tree)
  const progress = reporter(ctl, taskId, emit, entries.reduce((n, f) => n + f.size, 0))
  const dir = shQuote(remoteDir)
  const tar = `tar -xf - -C ${dir}`
  const command = `mkdir -p -- ${dir} && ` + (gzip ? pipeCommand('gzip -d -c', tar) : tar)
  await exchange(client, ctl, command, true, async stream => {
    const source = packTar(ctl, entries, progress)
    if (gzip) await pipeline(source, createGzip({ level: 1 }), stream)
    else await pipeline(source, stream)
  })
  progress(0)
}

export async function downloadFolderTar(
  client: Client, ctl: TransferControl, taskId: string, emit: ProgressHandler, gzip: boolean
): Promise<void> {
  const progress = reporter(ctl, taskId, emit, 0)
  const tar = `tar -cf - -C ${shQuote(ctl.remotePath)} .`
  const extractor = new TarExtractor(ctl, progress)
  try {
    await exchange(client, ctl, gzip ? pipeCommand(tar, 'gzip -1 -c') : tar, false, async stream => {
      if (gzip) await pipeline(stream, createGunzip(), (source: AsyncIterable<Buffer>) => extractor.extract(source))
      else await extractor.extract(stream)
    })
    await extractor.commit()
    ctl.total = ctl.transferred
    progress(0)
    if (ctl.note) emit(eventOf(ctl, taskId, 'running', { note: ctl.note }))
  } finally {
    await extractor.cleanup()
  }
}

export async function tryFolderTar(
  client: Client, ctl: TransferControl, taskId: string, emit: ProgressHandler,
  upload?: { remoteDir: string; tree: UploadTree & { links: string[]; truncated: boolean } }
): Promise<boolean> {
  await checkpoint(ctl)
  const dir = upload?.remoteDir ?? ctl.remotePath
  if (GZIP_UNSAFE_PATH_CHARS.test(dir) || /[\r\n]/.test(dir)) return false
  try {
    const { tar, gzip } = await probeTarCaps(client, ctl)
    await checkpoint(ctl)
    if (!tar) throw new TarUnavailableError('远端未提供 tar')
    if (upload) {
      const { tree } = upload
      await uploadFolderTar(client, ctl, taskId, emit, dir, tree, gzip)
      const notes: string[] = []
      if (!tree.files.length) notes.push('该文件夹里没有文件，已创建目录结构')
      if (tree.links.length) {
        notes.push(`跳过 ${tree.links.length} 个符号链接/目录联接（例如 ${tree.links.slice(0, 2).join('、')}）`)
      }
      if (tree.truncated) notes.push(`文件数超过 ${UPLOAD_FILE_LIMIT} 上限，已只上传前 ${UPLOAD_FILE_LIMIT} 个`)
      if (notes.length) {
        ctl.note = notes.join('；')
        emit(eventOf(ctl, taskId, 'running', { note: ctl.note }))
      }
    } else await downloadFolderTar(client, ctl, taskId, emit, gzip)
    return true
  } catch (err) {
    if (!(err instanceof TarUnavailableError)) throw err
    await checkpoint(ctl)
    console.warn('[sftp] 目录传输回退到逐文件模式', err.message)
    return false
  }
}
