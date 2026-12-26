import type dgram from 'node:dgram'
import type { promises as fs } from 'node:fs'
import type { TftpLogEvent } from '@shared/types'
import {
  DEFAULT_WINDOW_SIZE,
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

const DUP_ACK_THRESHOLD = 3

export interface Transfer {
  socket: dgram.Socket
  address: string
  port: number
  handle: fs.FileHandle
  mode: TftpIoMode
  size: number
  blockSize: number
  windowSize: number
  /** 内部保留绝对块号，只在收发时转换为 16 位。 */
  ackedBlock: number
  sentEndBlock: number
  finalBlock: number
  /** 协商期间只缓存 OACK，之后按块号顺序缓存未确认的 DATA。 */
  pending: Buffer[]
  dupAckCount: number
  /** 已触发过快速重传的停滞 ackedBlock，防止同一窗口重复 ACK 放大风暴 */
  lastFastRetransmitBlock: number | null
  retries: number
  timer?: NodeJS.Timeout
  /** OACK 已发、还没收到 ACK 0 */
  negotiating: boolean
  /** 只允许一个读盘循环，循环中每次重新检查可用窗口。 */
  sending: boolean
  closed: boolean
  /** buffered 模式：512 KB 滑动预读窗口 */
  readWindow: Buffer | null
  windowStart: number
  windowLength: number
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
  negotiating: boolean,
  windowSize = DEFAULT_WINDOW_SIZE
): Transfer {
  const transfer: Transfer = {
    socket,
    address: rinfo.address,
    port: rinfo.port,
    handle,
    mode: resolveTftpIoMode(),
    size,
    blockSize,
    windowSize,
    ackedBlock: 0,
    sentEndBlock: 0,
    finalBlock: Math.floor(size / blockSize) + 1,
    pending: [],
    dupAckCount: 0,
    lastFastRetransmitBlock: null,
    retries: 0,
    negotiating,
    sending: false,
    closed: false,
    readWindow: null,
    windowStart: 0,
    windowLength: 0,
    readCalls: 0,
    readBytes: 0,
    windowRefills: 0,
    sendCalls: 0
  }
  if (transfer.mode === 'buffered') {
    transfer.readWindow = Buffer.allocUnsafe(READ_WINDOW_BYTES)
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
    transfer.pending.length = 0
  } else {
    const advance = (acked - transfer.ackedBlock) & 0xffff
    if (advance > transfer.pending.length) return
    if (advance === 0) {
      if (!transfer.pending.length) return
      if (transfer.lastFastRetransmitBlock === transfer.ackedBlock) return
      transfer.dupAckCount += 1
      if (transfer.dupAckCount >= DUP_ACK_THRESHOLD) {
        transfer.lastFastRetransmitBlock = transfer.ackedBlock
        transfer.retries += 1
        if (transfer.retries > MAX_RETRIES) {
          hooks.log(
            'error',
            `重传 ${MAX_RETRIES} 次仍未收到确认，放弃。检查网线是否直连、PC 与板子是否同网段`
          )
          hooks.closeTransfer('超时')
          return
        }
        retransmit(transfer, hooks)
      }
      return
    }
    transfer.pending.splice(0, advance)
    transfer.ackedBlock += advance
  }

  transfer.retries = 0
  transfer.dupAckCount = 0
  transfer.lastFastRetransmitBlock = null
  if (transfer.timer) clearTimeout(transfer.timer)
  if (transfer.ackedBlock === transfer.finalBlock) {
    const fileSize = hooks.getFileSize()
    hooks.log(
      'info',
      `固件传输完成：${hooks.getFileName()} → ${transfer.address}（${formatSize(fileSize)}）`
    )
    hooks.setTransferred(fileSize)
    hooks.closeTransfer(null)
    return
  }

  if (transfer.pending.length) armTimer(transfer, hooks)
  void fillWindow(transfer, hooks)
}

export async function fillWindow(transfer: Transfer, hooks: TransferSessionHooks): Promise<void> {
  if (transfer.closed || transfer.sending || transfer.negotiating) return
  transfer.sending = true
  try {
    while (transfer.pending.length < transfer.windowSize && transfer.sentEndBlock < transfer.finalBlock) {
      const block = transfer.sentEndBlock + 1
      const offset = (block - 1) * transfer.blockSize
      let payload: Buffer = Buffer.alloc(0)
      if (offset < transfer.size) {
        const want = Math.min(transfer.blockSize, transfer.size - offset)
        if (transfer.mode === 'legacy') {
          const buf = Buffer.alloc(want)
          const { bytesRead } = await transfer.handle.read(buf, 0, want, offset)
          transfer.readCalls += 1
          transfer.readBytes += bytesRead
          if (bytesRead !== want) throw new Error('读取固件提前结束')
          payload = buf
        } else {
          payload = await readWindowPayload(transfer, offset, want)
        }
      }
      if (transfer.closed) return
      transfer.sentEndBlock = block
      hooks.setTransferred(Math.min(offset + payload.length, transfer.size))
      if (transfer.mode === 'legacy') {
        sendPacket(transfer, hooks.codec.dataPacket(block, payload), hooks)
      } else {
        // 预读区会在跨界时被覆盖，在途包必须独立持有数据直到确认。
        const packet = Buffer.allocUnsafe(4 + payload.length)
        packet.writeUInt16BE(OP_DATA, 0)
        packet.writeUInt16BE(block & 0xffff, 2)
        payload.copy(packet, 4)
        sendPacket(transfer, packet, hooks)
      }
    }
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

export function sendPacket(transfer: Transfer, packet: Buffer, hooks: TransferSessionHooks): void {
  if (transfer.closed) return
  transfer.pending.push(packet)
  transfer.socket.send(packet, transfer.port, transfer.address)
  transfer.sendCalls += 1
  hooks.captureStats(snapshotTransferStats(transfer))
  if (transfer.pending.length === 1) armTimer(transfer, hooks)
}

function retransmit(transfer: Transfer, hooks: TransferSessionHooks): void {
  transfer.dupAckCount = 0
  for (const packet of transfer.pending) {
    transfer.socket.send(packet, transfer.port, transfer.address)
    transfer.sendCalls += 1
  }
  hooks.captureStats(snapshotTransferStats(transfer))
  armTimer(transfer, hooks)
}

function armTimer(transfer: Transfer, hooks: TransferSessionHooks): void {
  if (transfer.timer) clearTimeout(transfer.timer)
  transfer.timer = setTimeout(() => {
    if (transfer.closed) return
    transfer.lastFastRetransmitBlock = null
    transfer.retries += 1
    if (transfer.retries > MAX_RETRIES) {
      hooks.log(
        'error',
        `重传 ${MAX_RETRIES} 次仍未收到确认，放弃。检查网线是否直连、PC 与板子是否同网段`
      )
      hooks.closeTransfer('超时')
      return
    }
    const first = transfer.negotiating ? 0 : (transfer.ackedBlock + 1) & 0xffff
    hooks.log('info', `等待确认超时，重传第 ${transfer.retries} 次（块 ${first}）`)
    retransmit(transfer, hooks)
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
