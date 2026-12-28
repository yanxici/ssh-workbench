import type { ZmodemConfirmEvent, ZmodemStateEvent } from '@shared/types'
import { recorder } from '../recorder'
import { onAdaptiveFeed, onAdaptiveFlush } from '../../util/adaptiveFlush'
import {
  keepTrzszTail,
  reassembleTrzszHandshake,
  looksLikeTrzszFrame,
  looksLikeTrzszMissing,
  stripTrzszHandshake,
  trzszManager,
  type TrzszBridgeHooks,
  type TrzszSession,
  type TrzszState
} from '../trzszBridge'
import { upsertRecord } from '../../store/transferRecord'
import { pickTrzszSaveDirectory, pickTrzszSendFiles } from '../trzszDialogs'
import { zmodemManager, type ZmodemBridgeHooks } from '../zmodemBridge'
import { pickZmodemSaveDirectory, pickZmodemSendFiles } from '../zmodemDialogs'
import type { OutputStreamContext, SessionRecord } from './types'

/** 记录终端输入中的 trz/tsz 触发，避免普通输出偶然包含报错文本时误报 */
export function noteTrzszInput(record: SessionRecord, data: string): void {
  if (record.kind !== 'ssh' || !data) return
  const tail = ((record.inputTail ?? '') + data).slice(-32)
  record.inputTail = tail
  if (/\bt[rs]z\b/i.test(tail)) record.lastTrzszInputAt = Date.now()
}

export function feed(
  ctx: OutputStreamContext,
  record: SessionRecord,
  raw: Buffer,
  text: string
): void {
  if (record.closed) return
  record.pendingRaw.push(raw)
  if (text) record.pendingText.push(text)
  const bytes = raw.length > 0 ? raw.length : Buffer.byteLength(text, 'utf8')
  const decision = onAdaptiveFeed(record.flushState, bytes)
  if (decision.flushNow) {
    if (record.flushTimer) {
      clearTimeout(record.flushTimer)
      record.flushTimer = undefined
    }
    flush(ctx, record)
    return
  }
  if (record.flushTimer) return
  record.flushTimer = setTimeout(() => {
    record.flushTimer = undefined
    flush(ctx, record)
  }, decision.delayMs)
}

export function flush(ctx: OutputStreamContext, record: SessionRecord): void {
  if (record.pendingRaw.length === 0) return
  // 原始字节：ZMODEM 等二进制协议必须基于未解码的字节流解析
  const raw = Buffer.concat(record.pendingRaw)
  const text = record.pendingText.join('')
  record.pendingRaw = []
  record.pendingText = []
  onAdaptiveFlush(
    record.flushState,
    raw.length > 0 ? raw.length : Buffer.byteLength(text, 'utf8')
  )
  const handlers = ctx.getHandlers()
  // 已经接管的 ZMODEM 会话只喂原始字节，避免 UTF-8 替换字符 U+FFFD 破坏二进制帧
  if (record.kind === 'ssh' && zmodemManager.isActive(record.id)) {
    const zm = zmodemManager.feed(record.id, raw, zmodemHooks(ctx, record))
    if (zm.passthrough.length > 0) {
      const shown = zm.passthrough.toString('utf8')
      handlers?.onData(record.id, shown)
      recorder.appendOutput(record.id, shown)
    }
    return
  }
  // trzsz 传输中只喂原始字节，防止 UTF-8 解码破坏二进制块
  const live = record.kind === 'ssh' ? trzszManager.get(record.id) : undefined
  if (live?.active && raw.length > 0) {
    // 进传输态即清空跨帧尾巴，避免传完后缓存过滤器重放旧握手串
    record.tail = ''
    const shown = live.processServerBytes(raw)
    if (shown) handlers?.onData(record.id, shown)
    return
  }
  const trzsz = record.kind === 'ssh' ? trzszFor(ctx, record, text) : undefined
  if (trzsz) {
    // 握手被切成两帧时补齐完整握手，并从本帧输出里剔除上一帧已显示的前缀
    const re = reassembleTrzszHandshake(record.handshakeTail, text)
    if (re.rest !== undefined) record.tail = keepTrzszTail('', re.rest)
    const shown = trzsz.processServerOutput(re.feed)
    const visible = re.shownSkip > 0 ? shown.slice(re.shownSkip) : shown
    if (visible) handlers?.onData(record.id, visible)
    const recorded = stripTrzszHandshake(text.slice(re.recordSkip))
    if (recorded) recorder.appendOutput(record.id, recorded)
    return
  }

  // 没有过滤器时仅在用户近期执行过 trz/tsz 后识别「远端没装 trz/tsz」，避免普通文本误报
  if (
    record.kind === 'ssh' &&
    text &&
    record.lastTrzszInputAt !== undefined &&
    Date.now() - record.lastTrzszInputAt <= 15_000 &&
    looksLikeTrzszMissing(text)
  ) {
    record.lastTrzszInputAt = undefined
    handlers?.onTrzszState?.(record.id, { active: false, notice: 'no-remote-trz' })
  }
  // ZMODEM 嗅探放在 trzsz 之后；handled=true 表示输出已由桥接层裁好，不再整帧吐出 text
  if (record.kind === 'ssh' && raw.length > 0) {
    const zm = zmodemManager.feed(record.id, raw, zmodemHooks(ctx, record))
    if (zm.handled) {
      record.tail = ''
      if (zm.passthrough.length > 0) {
        const shown = zm.passthrough.toString('utf8')
        handlers?.onData(record.id, shown)
        recorder.appendOutput(record.id, shown)
      }
      return
    }
  }
  if (text || raw.length) {
    handlers?.onData(record.id, text)
    if (text) recorder.appendOutput(record.id, text)
  }
}

/** 已存在就复用；只有文本里出现握手串才新建 */
export function trzszFor(
  ctx: OutputStreamContext,
  record: SessionRecord,
  text: string
): TrzszSession | undefined {
  const tail = record.tail
  record.handshakeTail = tail
  record.tail = keepTrzszTail(tail, text)
  const existing = trzszManager.get(record.id)
  if (existing) return existing
  if (!text || !looksLikeTrzszFrame(tail, text)) return undefined
  return trzszManager.ensure(record.id, trzszHooks(ctx, record), record.cols)
}

/**
 * 给渲染层用：主动上传（拖文件进终端 / 右键「发送文件」）。
 * 非 SSH 会话或未连接时返回 undefined，由调用方给出提示。
 */
export function ensureTrzsz(
  ctx: OutputStreamContext,
  sessionId: string
): TrzszSession | undefined {
  const rec = ctx.sessions.get(sessionId)
  if (!rec || rec.kind !== 'ssh' || rec.status !== 'connected') return undefined
  return trzszManager.ensure(rec.id, trzszHooks(ctx, rec), rec.cols)
}

export function trzszHooks(
  ctx: OutputStreamContext,
  record: SessionRecord
): TrzszBridgeHooks {
  return {
    // 控制帧是文本，数据块是原始字节，后者必须走 writeBytes；均不录制
    sendToServer: (data: string | Uint8Array) => {
      const rec = ctx.sessions.get(record.id)
      if (!rec || rec.status !== 'connected') return
      if (typeof data === 'string') rec.transport?.write(data)
      else rec.transport?.writeBytes(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    },
    emitText: (text: string) => {
      if (!text) return
      ctx.getHandlers()?.onData(record.id, text)
      recorder.appendOutput(record.id, text)
    },
    emitState: (state: TrzszState) => ctx.getHandlers()?.onTrzszState?.(record.id, state),
    recordTransfer: (rec) => {
      void upsertRecord({
        ...rec,
        connectionId: record.connectionId,
        connectionName: record.connectionName,
        target: record.target,
        sessionId: record.id
      })
    },
    pickSaveDirectory: pickTrzszSaveDirectory,
    pickSendFiles: pickTrzszSendFiles
  }
}

export function zmodemHooks(
  ctx: OutputStreamContext,
  record: SessionRecord
): ZmodemBridgeHooks {
  return {
    sendToServer: (bytes: Buffer) => {
      const rec = ctx.sessions.get(record.id)
      if (!rec || rec.status !== 'connected') return
      rec.transport?.writeBytes(bytes)
    },
    emitState: (state: ZmodemStateEvent) => ctx.getHandlers()?.onZmodemState?.(state),
    emitConfirm: (event: ZmodemConfirmEvent) => ctx.getHandlers()?.onZmodemConfirm?.(event),
    emitBytes: (bytes: Buffer) => {
      const shown = bytes.toString('utf8')
      if (!shown) return
      ctx.getHandlers()?.onData(record.id, shown)
      recorder.appendOutput(record.id, shown)
    },
    pickSaveDirectory: pickZmodemSaveDirectory,
    pickSendFiles: pickZmodemSendFiles,
    identity: () => ({
      connectionId: record.connectionId,
      connectionName: record.connectionName,
      target: record.target
    })
  }
}
