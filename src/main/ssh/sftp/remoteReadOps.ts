import { randomUUID } from 'node:crypto'
import type {
  RemoteText,
  RemoteTextReadMode,
  RemoteTextStreamChunk,
  RemoteTextStreamStart,
  TextEncoding
} from '@shared/types'
import { acceptChunk, beginStream, cancelStream, createStreamChunkState, finishStream } from '@shared/stateMachines/streamChunkMachine'
import { decodeStreamStart, detectTextEncoding } from '../../native'
import { shellReadRange, shellReadText } from '../shellFs'
import { readTextRange } from '../textRange'
import {
  EDIT_SIZE_LIMIT,
  EDIT_STREAM_CHUNK,
  EDIT_STREAM_FIRST,
  EDIT_STREAM_THRESHOLD,
  EDIT_WRITE_TIMEOUT_MS
} from './constants'
import type { GzipSessionTracker } from './gzipTextSession'
import {
  pClose,
  pLstat,
  pOpen,
  pReadFile,
  pStat,
  readRemoteRangePipelined
} from './sftpPrimitives'
import type {
  GzipReadStreamState,
  ReadStreamState,
  SftpBackendContext,
  SftpReadStreamState
} from './types'

/**
 * 远端文本读取与流式预读控制器：负责编辑器大文件首屏流、普通文本读取与大日志窗口范围读取。
 */
export class RemoteReadController {
  /**
   * 正在流式读取的编辑器文件。
   * 句柄必须跨 IPC 调用保留；渲染层关闭/切文件时通过 cancel 显式释放，
   * 会话断开时 clearSession 兜底清理。
   */
  private readonly readStreams = new Map<string, ReadStreamState>()
  /** 正在执行 beginReadText（尚未进入 readStreams）的会话引用计数 */
  private readonly openingReadStreams = new Map<string, number>()

  constructor(
    private readonly ctx: SftpBackendContext,
    private readonly gzip: GzipSessionTracker
  ) {}

  hasActiveReadStream(sessionId: string): boolean {
    if ((this.openingReadStreams.get(sessionId) ?? 0) > 0) return true
    for (const stream of this.readStreams.values()) {
      if (stream.sessionId === sessionId) return true
    }
    return false
  }

  clearSession(sessionId: string): void {
    for (const [streamId, stream] of [...this.readStreams]) {
      if (stream.sessionId !== sessionId) continue
      this.finishReadStream(streamId)
    }
    this.gzip.clearSession(sessionId)
  }

  /**
   * 开始读取远程文本：小文件直接整份返回，大文件只返回首屏并保留远端句柄。
   */
  async beginReadText(sessionId: string, path: string): Promise<RemoteTextStreamStart> {
    const timing = process.env.SWB_EDITOR_TIMING === '1'
    const t0 = performance.now()
    const logBegin = (mode: RemoteTextReadMode, size: number, lstatMs: number, gzipMs: number, fallback?: string): void => {
      if (!timing) return
      console.log(`[editor-begin] mode=${mode} size=${size} lstat=${Math.round(lstatMs)}ms gzip=${Math.round(gzipMs)}ms total=${Math.round(performance.now() - t0)}ms${fallback ? ` fallback=${fallback}` : ''} path=${path}`)
    }

    this.openingReadStreams.set(sessionId, (this.openingReadStreams.get(sessionId) ?? 0) + 1)
    try {
      if ((await this.ctx.resolveBackend(sessionId)) === 'shell') {
        const shellStat = await this.ctx.stat(sessionId, path)
        const read = await shellReadText(
          await this.ctx.shellClient(sessionId),
          path,
          detectTextEncoding,
          EDIT_SIZE_LIMIT,
          EDIT_WRITE_TIMEOUT_MS
        )
        const size = read.bytes ?? shellStat.size
        logBegin('shell', size, 0, 0)
        return {
          streamId: null,
          size,
          mtime: shellStat.mtime,
          encoding: read.encoding,
          content: read.content,
          received: size,
          done: true,
          mode: 'shell',
          decodeErrors: read.decodeErrors === true
        }
      }

      const sftp = await this.ctx.getSftp(sessionId)
      const tStatStart = performance.now()
      const st = await pLstat(sftp, path)
      let size = st.size
      let stForMeta = st
      if (st.isSymbolicLink()) {
        const target = await pStat(sftp, path)
        size = target.size
        stForMeta = target
      }
      const lstatMs = performance.now() - tStatStart
      const mtime = Math.round((stForMeta.mtime ?? 0) * 1000)
      if (size > EDIT_SIZE_LIMIT) {
        throw new Error(
          `文件过大（${(size / 1048576).toFixed(1)} MB），请下载到本地后再编辑（上限 32 MB）`
        )
      }

      if (size <= EDIT_STREAM_THRESHOLD) {
        const buf = await pReadFile(sftp, path).catch((err: unknown) => {
          throw new Error(`读取失败：${err instanceof Error ? err.message : String(err)}`)
        })
        if (
          buf.includes(0) &&
          !(buf[0] === 0xff && buf[1] === 0xfe) &&
          !(buf[0] === 0xfe && buf[1] === 0xff)
        ) {
          throw new Error('该文件看起来是二进制文件，无法以文本方式编辑')
        }
        const decoded = detectTextEncoding(buf)
        logBegin('small', size, lstatMs, 0)
        return {
          streamId: null,
          size,
          mtime,
          encoding: decoded.encoding,
          content: decoded.content,
          received: buf.length,
          done: true,
          mode: 'small',
          decodeErrors: decoded.decodeErrors
        }
      }

      const tGzipStart = performance.now()
      const gzip = await this.gzip.tryOpenGzipText(sessionId, path, size)
      const gzipMs = performance.now() - tGzipStart
      if (gzip.ok) {
        if (gzip.eof) {
          gzip.reader.cancel()
          logBegin('gzip', size, lstatMs, gzipMs)
          return {
            streamId: null,
            size,
            mtime,
            encoding: gzip.encoding,
            content: gzip.content + gzip.textDecoder.end(),
            received: Math.min(size, gzip.first.length),
            done: true,
            mode: 'gzip',
            decodeErrors: gzip.decodeErrors || gzip.textDecoder.decodeErrors
          }
        }
        const streamId = randomUUID()
        const chunkState = acceptChunk(beginStream(createStreamChunkState(), streamId, 'gzip', size).state, streamId, 0, gzip.first.length).state
        const state: GzipReadStreamState = {
          kind: 'gzip',
          sessionId,
          path,
          startedAt: t0,
          chunks: 0,
          size,
          cancelled: false,
          received: gzip.first.length,
          textDecoder: gzip.textDecoder,
          prefetch: null,
          reader: gzip.reader,
          chunkState
        }
        this.readStreams.set(streamId, state)
        this.startPrefetch(state)
        logBegin('gzip', size, lstatMs, gzipMs)
        return {
          streamId,
          size,
          mtime,
          encoding: gzip.encoding,
          content: gzip.content,
          received: gzip.first.length,
          done: false,
          mode: 'gzip',
          decodeErrors: gzip.decodeErrors
        }
      }

      const handle = await pOpen(sftp, path, 'r')
      try {
        const firstLength = Math.min(size, EDIT_STREAM_FIRST)
        const first =
          firstLength > 0
            ? await readRemoteRangePipelined(sftp, handle, firstLength, 0)
            : Buffer.alloc(0)
        if (first.length === 0) {
          void pClose(sftp, handle)
          logBegin('sftp', size, lstatMs, gzipMs, gzip.reason)
          return {
            streamId: null,
            size,
            mtime,
            encoding: 'utf-8',
            content: '',
            received: 0,
            done: true,
            mode: 'sftp',
            fallbackReason: gzip.reason
          }
        }
        const decoded = decodeStreamStart(first)
        if (first.length >= size) {
          void pClose(sftp, handle)
          logBegin('sftp', size, lstatMs, gzipMs, gzip.reason)
          return {
            streamId: null,
            size,
            mtime,
            encoding: decoded.encoding,
            content: decoded.content + decoded.decoder.end(),
            received: first.length,
            done: true,
            mode: 'sftp',
            fallbackReason: gzip.reason,
            decodeErrors: decoded.decodeErrors || decoded.decoder.decodeErrors
          }
        }
        const streamId = randomUUID()
        const chunkState = acceptChunk(beginStream(createStreamChunkState(), streamId, 'sftp', size).state, streamId, 0, first.length).state
        const state: SftpReadStreamState = {
          kind: 'sftp',
          sessionId,
          path,
          startedAt: t0,
          chunks: 0,
          sftp,
          handle,
          size,
          cancelled: false,
          offset: first.length,
          received: first.length,
          textDecoder: decoded.decoder,
          prefetch: null,
          chunkState
        }
        this.readStreams.set(streamId, state)
        this.startPrefetch(state)
        logBegin('sftp', size, lstatMs, gzipMs, gzip.reason)
        return {
          streamId,
          size,
          mtime,
          encoding: decoded.encoding,
          content: decoded.content,
          received: first.length,
          done: false,
          mode: 'sftp',
          fallbackReason: gzip.reason,
          decodeErrors: decoded.decodeErrors
        }
      } catch (err) {
        await pClose(sftp, handle)
        throw err
      }
    } finally {
      const next = (this.openingReadStreams.get(sessionId) ?? 1) - 1
      if (next <= 0) this.openingReadStreams.delete(sessionId)
      else this.openingReadStreams.set(sessionId, next)
    }
  }

  private startPrefetch(state: ReadStreamState): void {
    if (state.prefetch) return

    if (state.kind === 'sftp') {
      const remaining = Math.max(0, state.size - state.offset)
      if (remaining <= 0) {
        state.prefetch = Promise.resolve({ buf: Buffer.alloc(0), eof: true })
        return
      }
      const requested = Math.min(EDIT_STREAM_CHUNK, remaining)
      const position = state.offset
      const promise = this.afterMetaOpsPause(() =>
        readRemoteRangePipelined(state.sftp, state.handle, requested, position, () => state.cancelled)
      ).then((buf) => ({ buf, eof: buf.length < requested }))
      state.prefetch = promise
      void promise.catch(() => undefined)
      return
    }

    const promise = this.afterMetaOpsPause(() => state.reader.take(EDIT_STREAM_CHUNK))
    state.prefetch = promise
    void promise.catch(() => undefined)
  }

  /** 大文件后台预读给前台目录操作让路：只让一拍，不会饿死读流 */
  private afterMetaOpsPause<T>(run: () => Promise<T>): Promise<T> {
    if (!this.ctx.hasActiveMetaOps()) return run()
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        run().then(resolve, reject)
      }, 0)
      timer.unref?.()
    })
  }

  async readNextText(streamId: string): Promise<RemoteTextStreamChunk> {
    const state = this.readStreams.get(streamId)
    if (!state) throw new Error('读取流已结束或不存在，请重新打开文件')

    let pending = state.prefetch
    if (!pending) {
      this.startPrefetch(state)
      pending = state.prefetch
    }
    if (!pending) throw new Error('读取流没有可用的预读块，请重新打开文件')
    state.prefetch = null
    try {
      const prefetched = await pending
      if (this.readStreams.get(streamId) !== state) throw new Error('读取流已取消')
      if (prefetched.buf.length === 0 && !prefetched.eof) {
        throw new Error('读取流返回空块但未结束')
      }
      if (prefetched.buf.length === 0) {
        const content = state.textDecoder.end()
        state.chunkState = finishStream(state.chunkState, streamId).state
        if (process.env.SWB_EDITOR_TIMING === '1') {
          const wire = state.kind === 'gzip' ? state.reader.getWireBytes() : state.received
          console.log(`[editor-stream] mode=${state.kind} size=${state.size} wire=${wire} chunks=${state.chunks} total=${Math.round(performance.now() - state.startedAt)}ms path=${state.path}`)
        }
        this.finishReadStream(streamId)
        return { content, received: state.received, done: true, decodeErrors: state.textDecoder.decodeErrors }
      }

      const step = acceptChunk(state.chunkState, streamId, state.chunks + 1, prefetched.buf.length)
      if (!step.accepted) throw new Error('读取流已取消')
      state.chunkState = step.state
      state.chunks += 1
      if (state.kind === 'sftp') state.offset += prefetched.buf.length
      state.received = Math.min(state.size, state.chunkState.receivedBytes)
      const done =
        prefetched.eof || (state.kind === 'sftp' && state.received >= state.size)
      if (!done) this.startPrefetch(state)

      let content = state.textDecoder.write(prefetched.buf)
      if (done) {
        content += state.textDecoder.end()
        state.chunkState = finishStream(state.chunkState, streamId).state
        if (process.env.SWB_EDITOR_TIMING === '1') {
          const wire = state.kind === 'gzip' ? state.reader.getWireBytes() : state.received
          console.log(`[editor-stream] mode=${state.kind} size=${state.size} wire=${wire} chunks=${state.chunks} total=${Math.round(performance.now() - state.startedAt)}ms path=${state.path}`)
        }
        this.finishReadStream(streamId)
      }
      return { content, received: state.received, done, decodeErrors: state.textDecoder.decodeErrors }
    } catch (err) {
      const cancelled = state.cancelled
      this.finishReadStream(streamId)
      throw cancelled ? new Error('读取流已取消') : err
    }
  }

  cancelReadText(streamId: string): void {
    this.finishReadStream(streamId)
  }

  private finishReadStream(streamId: string): void {
    const state = this.readStreams.get(streamId)
    if (!state) return
    state.cancelled = true
    state.chunkState = cancelStream(state.chunkState, streamId).state
    this.readStreams.delete(streamId)
    const pending = state.prefetch
    state.prefetch = null
    if (pending) void pending.catch(() => undefined)
    if (state.kind === 'gzip') {
      state.reader.cancel()
      return
    }
    void pClose(state.sftp, state.handle)
  }

  async readText(sessionId: string, path: string): Promise<RemoteText> {
    const timing = process.env.SWB_EDITOR_TIMING === '1'
    const t0 = performance.now()
    if ((await this.ctx.resolveBackend(sessionId)) === 'shell') {
      return shellReadText(
        await this.ctx.shellClient(sessionId),
        path,
        detectTextEncoding,
        EDIT_SIZE_LIMIT,
        EDIT_WRITE_TIMEOUT_MS
      )
    }
    const sftp = await this.ctx.getSftp(sessionId)
    const st = await pLstat(sftp, path)
    const tStat = performance.now()
    if (st.isSymbolicLink()) {
      const target = await pStat(sftp, path)
      if (target.size > EDIT_SIZE_LIMIT) {
        throw new Error(
          `文件过大（${(target.size / 1048576).toFixed(1)} MB），请下载到本地后再编辑（上限 32 MB）`
        )
      }
    } else if (st.size > EDIT_SIZE_LIMIT) {
      throw new Error(
        `文件过大（${(st.size / 1048576).toFixed(1)} MB），请下载到本地后再编辑（上限 32 MB）`
      )
    }
    const buf = await pReadFile(sftp, path).catch((err: unknown) => {
      throw new Error(`读取失败：${err instanceof Error ? err.message : String(err)}`)
    })
    const tRead = performance.now()
    if (
      buf.includes(0) &&
      !(buf[0] === 0xff && buf[1] === 0xfe) &&
      !(buf[0] === 0xfe && buf[1] === 0xff)
    ) {
      throw new Error('该文件看起来是二进制文件，无法以文本方式编辑')
    }
    const decoded = detectTextEncoding(buf)
    if (timing) {
      console.log(
        `[editor-read] size=${buf.length} stat=${Math.round(tStat - t0)}ms ` +
          `read=${Math.round(tRead - tStat)}ms decode=${Math.round(performance.now() - tRead)}ms`
      )
    }
    return decoded
  }

  /** 只读大文件查看：按字节窗口读取，避免把整份 100MB 文件送进渲染层 */
  async readRange(
    sessionId: string,
    path: string,
    offset: number,
    length: number
  ): Promise<{
    content: string
    encoding: TextEncoding
    offset: number
    size: number
    mtime: number
  }> {
    if ((await this.ctx.resolveBackend(sessionId)) === 'shell') {
      const st = await this.ctx.stat(sessionId, path)
      const client = await this.ctx.shellClient(sessionId)
      return readTextRange(st, offset, length, (start, count) =>
        shellReadRange(client, path, start, count, EDIT_WRITE_TIMEOUT_MS)
      )
    }
    const sftp = await this.ctx.getSftp(sessionId)
    const st = await pStat(sftp, path)
    const handle = await pOpen(sftp, path, 'r')
    try {
      return await readTextRange(
        { size: st.size, mtime: Math.round((st.mtime ?? 0) * 1000) },
        offset,
        length,
        (start, count) => readRemoteRangePipelined(sftp, handle, count, start)
      )
    } finally {
      void pClose(sftp, handle)
    }
  }
}
