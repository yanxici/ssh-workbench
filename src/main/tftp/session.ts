import type dgram from 'node:dgram'
import type { promises as fs } from 'node:fs'
import type { TftpLogEvent } from '@shared/types'
import {
  ERR_UNKNOWN_TID,
  formatSize,
  MAX_RETRIES,
  OP_ACK,
  OP_DATA,
  OP_ERROR,
  READ_WINDOW_BYTES,
  resolveTftpIoMode,
  RETRY_TIMEOUT_MS,
  type TftpIoMode,
  type TftpIoStats,
  type TftpPacketCodec
} from './packet'

export interface Transfer {
  socket: dgram.Socket
  address: string
  port: number
  handle: fs.FileHandle
  mode: TftpIoMode
  size: number
  blockSize: number
  /** 最近发出的块号；OACK 阶段为 0 */
  block: number
  /** 最近一次发出的包，重传时原样再发 */
  lastPacket: Buffer
  /** lastPacket 的有效长度；复用发包缓冲后不能再靠底层 Buffer.length */
  lastPacketLen: number
  /** 最近一个 DATA 包的实际 payload 长度，末块判断只看它 */
  lastPayloadLen: number
  retries: number
  timer?: NodeJS.Timeout
  /** OACK 已发、还没收到 ACK 0 */
  negotiating: boolean
  /** 正在读盘/发包：重复 ACK 与超时重传都会触发 sendBlock，串行化避免乱序 */
  sending: boolean
  closed: boolean
  /** buffered 模式：512 KB 滑动预读窗口 */
  readWindow: Buffer | null
  windowStart: number
  windowLength: number
  /** buffered 模式：单个 4 + blockSize 发包缓冲 */
  packet: Buffer | null
  readCalls: number
  readBytes: number
  windowRefills: number
  sendCalls: number
}

export interface TransferSessionHooks {
  codec: Pick<TftpPacketCodec, 'dataPacket' | 'errorPacket' | 'oackPacket'>
  getFileName: () => string | null
  getFileSize: () => number
  isCurrent: (transfer: Transfer) => boolean
  setTransferred: (bytes: number) => void
  captureStats: (stats: TftpIoStats) => void
  closeTransfer: (reason: string | null) => void
  log: (level: TftpLogEvent['level'], message: string) => void
}

export function createTransfer(
  socket: dgram.Socket,
  rinfo: dgram.RemoteInfo,
  handle: fs.FileHandle,
  size: number,
  blockSize: number,
  negotiating: boolean
): Transfer {
  const transfer: Transfer = {
    socket,
    address: rinfo.address,
    port: rinfo.port,
    handle,
    mode: resolveTftpIoMode(),
    size,
    blockSize,
    block: 0,
    lastPacket: Buffer.alloc(0),
    lastPacketLen: 0,
    lastPayloadLen: 0,
    retries: 0,
    negotiating,
    sending: false,
    closed: false,
    readWindow: null,
    windowStart: 0,
    windowLength: 0,
    packet: null,
    readCalls: 0,
    readBytes: 0,
    windowRefills: 0,
    sendCalls: 0
  }
  if (transfer.mode === 'buffered') {
    transfer.readWindow = Buffer.allocUnsafe(READ_WINDOW_BYTES)
    transfer.packet = Buffer.allocUnsafe(4 + blockSize)
  }
  return transfer
}

export function snapshotTransferStats(transfer: Transfer): TftpIoStats {
  return {
    mode: transfer.mode,
    readCalls: transfer.readCalls,
    readBytes: transfer.readBytes,
    windowRefills: transfer.windowRefills,
    sendCalls: transfer.sendCalls
  }
}

export function handleTransferMessage(
  transfer: Transfer,
  msg: Buffer,
  from: dgram.RemoteInfo,
  hooks: TransferSessionHooks
): void {
  if (transfer.closed || msg.length < 4) return
  /*
   * TID 校验（RFC 1350）：一个传输只认同一个对端地址+端口。
   *
   * 原来完全不看 rinfo，于是这里收到的任何杂包都会让服务器往
   * transfer.port（正在刷机的板子）回一个 ERR_UNKNOWN_TID ——
   * 板子收到自己传输上的错误包会立刻中止，刷机就断在半路。
   * 错误包只能发给真正的发送方。
   */
  if (from.address !== transfer.address || from.port !== transfer.port) {
    transfer.socket.send(
      hooks.codec.errorPacket(ERR_UNKNOWN_TID, 'Unknown transfer ID'),
      from.port,
      from.address
    )
    return
  }
  const opcode = msg.readUInt16BE(0)

  if (opcode === OP_ERROR) {
    const code = msg.readUInt16BE(2)
    const text = msg.subarray(4).toString('latin1').replace(/\0+$/, '')
    hooks.log('error', `板子报错（code ${code}）：${text || '无描述'}`)
    hooks.closeTransfer('对端中止')
    return
  }

  if (opcode !== OP_ACK) {
    // 同一个 TID 上的非 ACK 包：协议外的东西，忽略即可，不能回错误把它踢掉
    return
  }

  const acked = msg.readUInt16BE(2)
  if (transfer.negotiating) {
    if (acked !== 0) return
    transfer.negotiating = false
    transfer.retries = 0
    void sendBlock(transfer, 1, hooks)
    return
  }

  // 重复 ACK（网络重复包）不推进
  if (acked !== (transfer.block & 0xffff)) return

  const payloadLen = transfer.lastPayloadLen
  if (payloadLen < transfer.blockSize) {
    // 最后一块（含刚好整除时补的 0 字节块）已被确认
    const fileSize = hooks.getFileSize()
    hooks.log(
      'info',
      `固件传输完成：${hooks.getFileName()} → ${transfer.address}（${formatSize(fileSize)}）`
    )
    hooks.setTransferred(fileSize)
    hooks.closeTransfer(null)
    return
  }

  transfer.retries = 0
  void sendBlock(transfer, transfer.block + 1, hooks)
}

export async function sendBlock(
  transfer: Transfer,
  block: number,
  hooks: TransferSessionHooks
): Promise<void> {
  if (transfer.closed) return
  /*
   * 串行化：重复 ACK 与超时重传都会再进来一次，两次 read 并发会读到
   * 同一段偏移并把包发出两遍，板子那边看着像丢包重传，实际是乱序覆盖。
   */
  if (transfer.sending) return
  transfer.sending = true
  try {
    const offset = (block - 1) * transfer.blockSize
    let payload: Buffer = Buffer.alloc(0)
    if (offset < transfer.size) {
      const want = Math.min(transfer.blockSize, transfer.size - offset)
      if (transfer.mode === 'legacy') {
        const buf = Buffer.alloc(want)
        const { bytesRead } = await transfer.handle.read(buf, 0, want, offset)
        transfer.readCalls += 1
        transfer.readBytes += bytesRead
        payload = buf.subarray(0, bytesRead)
      } else {
        payload = await readWindowPayload(transfer, offset, want)
      }
    }
    if (transfer.closed) return
    transfer.block = block
    hooks.setTransferred(Math.min(offset + payload.length, transfer.size))
    if (transfer.mode === 'legacy') {
      const packet = hooks.codec.dataPacket(block, payload)
      sendPacket(transfer, packet, hooks, payload.length)
    } else {
      const packet = transfer.packet as Buffer
      packet.writeUInt16BE(OP_DATA, 0)
      packet.writeUInt16BE(block & 0xffff, 2)
      payload.copy(packet, 4)
      sendPacket(transfer, packet.subarray(0, 4 + payload.length), hooks, payload.length)
    }
    hooks.captureStats(snapshotTransferStats(transfer))
  } catch (err) {
    // read 失败以前是裸 rejection（void 掉的 Promise），进程会直接崩。
    // 但旧传输的 read 失败不能把已经开始的下一轮传输关掉。
    if (transfer.closed || !hooks.isCurrent(transfer)) return
    hooks.log('error', `读取固件失败：${err instanceof Error ? err.message : String(err)}`)
    hooks.closeTransfer('读取失败')
  } finally {
    transfer.sending = false
  }
}

/** 发包并排一次超时重传；收到 ACK 后由 handleTransferMessage 重排 */
export function sendPacket(
  transfer: Transfer,
  packet: Buffer,
  hooks: TransferSessionHooks,
  payloadLen: number = Math.max(0, packet.length - 4)
): void {
  if (transfer.closed) return
  transfer.lastPacket = packet
  transfer.lastPacketLen = packet.length
  transfer.lastPayloadLen = payloadLen
  transfer.sendCalls += 1
  transfer.socket.send(packet, transfer.port, transfer.address)
  armTimer(transfer, hooks)
}

function armTimer(transfer: Transfer, hooks: TransferSessionHooks): void {
  if (transfer.timer) clearTimeout(transfer.timer)
  transfer.timer = setTimeout(() => {
    if (transfer.closed) return
    transfer.retries += 1
    if (transfer.retries > MAX_RETRIES) {
      hooks.log(
        'error',
        `重传 ${MAX_RETRIES} 次仍未收到确认，放弃。检查网线是否直连、PC 与板子是否同网段`
      )
      hooks.closeTransfer('超时')
      return
    }
    hooks.log('info', `等待确认超时，重传第 ${transfer.retries} 次（块 ${transfer.block}）`)
    transfer.sendCalls += 1
    transfer.socket.send(
      transfer.lastPacket.subarray(0, transfer.lastPacketLen),
      transfer.port,
      transfer.address
    )
    armTimer(transfer, hooks)
  }, RETRY_TIMEOUT_MS)
}

async function readWindowPayload(
  transfer: Transfer,
  offset: number,
  want: number
): Promise<Buffer> {
  const window = transfer.readWindow as Buffer
  const end = transfer.windowStart + transfer.windowLength
  if (offset < transfer.windowStart || offset >= end || offset + want > end) {
    const target = Math.min(READ_WINDOW_BYTES, transfer.size - offset)
    let total = 0
    transfer.windowRefills += 1
    while (total < target) {
      const { bytesRead } = await transfer.handle.read(
        window,
        total,
        target - total,
        offset + total
      )
      transfer.readCalls += 1
      transfer.readBytes += bytesRead
      if (bytesRead <= 0) break
      total += bytesRead
    }
    transfer.windowStart = offset
    transfer.windowLength = total
  }
  const local = offset - transfer.windowStart
  const available = Math.min(want, transfer.windowLength - local)
  if (available < want) throw new Error('读取固件提前结束')
  return window.subarray(local, local + available)
}
