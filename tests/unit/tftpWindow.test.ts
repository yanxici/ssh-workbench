import dgram from 'node:dgram'
import { on } from 'node:events'
import { mkdtemp, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_RETRIES,
  MAX_WINDOW_SIZE,
  RETRY_TIMEOUT_MS,
  createTftpPacketCodec
} from '../../src/main/tftp/packet'
import { TftpServer, clampWindowSize, dataPacket, errorPacket, oackPacket } from '../../src/main/tftp/server'
import {
  createTransfer,
  fillWindow,
  handleTransferMessage,
  type TransferSessionHooks
} from '../../src/main/tftp/session'

const peer = { address: '127.0.0.1', port: 12345, family: 'IPv4', size: 4 } as const

function ack(block: number): Buffer {
  const packet = Buffer.alloc(4)
  packet.writeUInt16BE(4)
  packet.writeUInt16BE(block & 0xffff, 2)
  return packet
}

function session(size = 80, windowSize = 4) {
  vi.useFakeTimers()
  const sent: Buffer[] = []
  const socket = { send: (packet: Buffer) => sent.push(packet) } as unknown as dgram.Socket
  const handle = {
    async read(buffer: Buffer, start: number, length: number, offset: number) {
      buffer.fill(offset & 255, start, start + length)
      return { bytesRead: length }
    }
  } as unknown as FileHandle
  const transfer = createTransfer(socket, peer, handle, size, 8, true, windowSize)
  const closeTransfer = vi.fn(() => {
    transfer.closed = true
    clearTimeout(transfer.timer)
  })
  const hooks: TransferSessionHooks = {
    codec: { dataPacket, errorPacket, oackPacket },
    getFileName: () => 'fw.bin',
    getFileSize: () => size,
    isCurrent: () => true,
    setTransferred: vi.fn(),
    captureStats: vi.fn(),
    closeTransfer,
    log: vi.fn()
  }
  async function confirm(block: number) {
    handleTransferMessage(transfer, ack(block), peer, hooks)
    await vi.advanceTimersByTimeAsync(0)
  }
  return { transfer, hooks, sent, confirm, blocks: () => sent.map(p => p.readUInt16BE(2)) }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('RFC 7440', () => {
  it('matches decimal prefix parsing with and without native support', () => {
    const fallback = createTftpPacketCodec({
      tftpParseRrqNative: () => null,
      tftpClampBlockSizeNative: () => null,
      tftpClampWindowSizeNative: () => null,
      tftpDataPacketNative: () => null,
      tftpOackPacketNative: () => null,
      tftpErrorPacketNative: () => null
    })
    for (const parse of [fallback.clampWindowSize, clampWindowSize]) {
      expect(parse('\ufeff4')).toBe(4)
      expect(parse('\u00854')).toBe(1)
      expect([undefined, '0', '-3', '4.9', '64', 'bad', '  +12x'].map(parse))
        .toEqual([1, 1, 1, 4, 16, 1, 12])
    }
  })

  it('only fills newly freed slots for individual and cumulative ACKs', async () => {
    const { confirm, blocks } = session()
    await confirm(0)
    expect(blocks()).toEqual([1, 2, 3, 4])
    await confirm(1)
    expect(blocks()).toEqual([1, 2, 3, 4, 5])
    await confirm(2)
    expect(blocks()).toEqual([1, 2, 3, 4, 5, 6])
    await confirm(1)
    await confirm(7)
    await confirm(6)
    expect(blocks()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  })

  it('waits for three duplicates and resets on retransmit and progress', async () => {
    const { confirm, blocks, transfer } = session()
    await confirm(0)
    await confirm(0)
    await confirm(1)
    const reads = transfer.readCalls
    await confirm(1)
    expect(blocks()).toEqual([1, 2, 3, 4, 5])
    await confirm(1)
    expect(blocks()).toEqual([1, 2, 3, 4, 5])
    await confirm(1)
    expect(blocks()).toEqual([1, 2, 3, 4, 5, 2, 3, 4, 5])
    await confirm(1)
    await confirm(1)
    expect(transfer.sendCalls).toBe(9)
    expect(transfer.readCalls).toBe(reads)
  })

  it('prevents dup-ACK window amplification storms and enforces MAX_RETRIES across fast retransmits', async () => {
    const { confirm, hooks, transfer } = session(80, 4)
    await confirm(0)
    await confirm(1)
    const beforeDup = transfer.sendCalls

    // 同一停滞 ackedBlock 收到 12 个重复 ACK：最多触发 1 次快速重传（而非 4 次放大风暴）
    for (let i = 0; i < 12; i += 1) await confirm(1)
    expect(transfer.sendCalls).toBe(beforeDup + 4)
    expect(transfer.retries).toBe(1)

    // 停滞对端反复在超时前后刷 dup ACK：快速重传计入 retries，超过 MAX_RETRIES 必终止而非活锁
    for (let round = 0; round < MAX_RETRIES + 2; round += 1) {
      if (transfer.closed) break
      await vi.advanceTimersByTimeAsync(RETRY_TIMEOUT_MS)
      if (transfer.closed) break
      await confirm(1)
      await confirm(1)
      await confirm(1)
    }
    expect(hooks.closeTransfer).toHaveBeenCalledWith('超时')
    expect(transfer.closed).toBe(true)
  })

  it('retries only outstanding packets and stops at the retry limit', async () => {
    const { confirm, blocks, hooks, transfer } = session(32)
    await confirm(0)
    await confirm(2)
    await vi.advanceTimersByTimeAsync(RETRY_TIMEOUT_MS)
    expect(blocks()).toEqual([1, 2, 3, 4, 5, 3, 4, 5])
    await confirm(3)
    expect(transfer.retries).toBe(0)
    await vi.advanceTimersByTimeAsync(RETRY_TIMEOUT_MS * MAX_RETRIES)
    expect(hooks.closeTransfer).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(RETRY_TIMEOUT_MS)
    expect(hooks.closeTransfer).toHaveBeenCalledWith('超时')
    expect(transfer.sendCalls).toBe(8 + MAX_RETRIES * 2)
  })

  it('requires the ACK for the empty final packet', async () => {
    const { confirm, sent, hooks } = session(32)
    await confirm(0)
    await confirm(4)
    expect(sent.map(p => p.length)).toEqual([12, 12, 12, 12, 4])
    expect(hooks.closeTransfer).not.toHaveBeenCalled()
    await confirm(5)
    expect(hooks.closeTransfer).toHaveBeenCalledWith(null)
  })

  it('slides across 65535 and ignores stale ACKs after wrap', async () => {
    const { transfer, hooks, blocks, confirm } = session(65538 * 8)
    transfer.negotiating = false
    transfer.sentEndBlock = 65533
    transfer.ackedBlock = 65533
    await fillWindow(transfer, hooks)
    expect(blocks()).toEqual([65534, 65535, 0, 1])
    await confirm(65535)
    await confirm(0)
    await confirm(65535)
    expect(transfer.ackedBlock).toBe(65536)
    expect(blocks()).toEqual([65534, 65535, 0, 1, 2, 3])
    await confirm(3)
    expect(hooks.closeTransfer).toHaveBeenCalledWith(null)
  })
})

async function download(source: Buffer, requested?: number) {
  const folder = await mkdtemp(join(tmpdir(), 'tftp-window-'))
  const path = join(folder, 'fw.bin')
  const server = new TftpServer()
  const client = dgram.createSocket('udp4')
  const messages = on(client, 'message', { signal: AbortSignal.timeout(8000) })
  const completed = vi.fn()
  server.setLogHandler(event => {
    if (event.message.includes('固件传输完成')) completed()
  })
  try {
    await writeFile(path, source)
    const { port } = await server.start(path, 0)
    const fields = ['fw.bin', 'octet', 'tsize', '0']
    if (requested !== undefined) fields.push('windowsize', String(requested))
    const rrq = Buffer.from('\x00\x01' + fields.join('\0') + '\0', 'latin1')
    client.send(rrq, port, peer.address)
    const [reply, remote] = (await messages.next()).value as [Buffer, dgram.RemoteInfo]
    const width = Math.min(requested ?? 1, MAX_WINDOW_SIZE)
    expect(reply.readUInt16BE()).toBe(6)
    const options = reply.subarray(2).toString('latin1').split('\0')
    expect(options).toEqual(requested === undefined
      ? ['tsize', String(source.length), '']
      : ['windowsize', String(width), 'tsize', String(source.length), ''])
    client.send(ack(0), remote.port, peer.address)
    const chunks: Buffer[] = []
    for await (const [packet, from] of messages) {
      expect(from.port).toBe(remote.port)
      expect(packet.readUInt16BE()).toBe(3)
      const block = chunks.length + 1
      expect(packet.readUInt16BE(2)).toBe(block & 0xffff)
      chunks.push(packet.subarray(4))
      const last = packet.length < 516
      if (block % width === 0 || last) {
        expect(server.ioStats()?.sendCalls).toBe(block + 1)
        client.send(ack(block), remote.port, peer.address)
      }
      if (last) break
    }
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce(), { interval: 5 })
    return Buffer.concat(chunks)
  } finally {
    await messages.return?.()
    client.close()
    server.stop()
    await rm(folder, { recursive: true, force: true })
  }
}

it('omits an unrequested window and clamps an oversized request', async () => {
  const source = Buffer.alloc(9000, 42)
  expect(await download(source)).toEqual(source)
  expect(await download(source, 64)).toEqual(source)
})

it.each(['legacy', 'buffered'])('preserves UDP bytes in %s mode', async mode => {
  vi.stubEnv('PORTIX_TFTP_IO_MODE', mode)
  const source = Buffer.alloc(512 * 1024 + 137)
  for (let i = 0; i < source.length; i++) source[i] = (i * 31 + (i >> 9)) & 255
  const single = await download(source, 1)
  const pipelined = await download(source, 4)
  expect(single.equals(source)).toBe(true)
  expect(pipelined.equals(single)).toBe(true)
}, 15000)
