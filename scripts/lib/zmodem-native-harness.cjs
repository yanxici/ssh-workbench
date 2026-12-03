/**
 * Rust ZMODEM 会话与真实 zmodem.js 对端的互操作驱动。
 *
 * 只给 verify-zmodem*.cjs 用：把两边 callback 产生的字节放进队列，
 * 交替泵送直到都在等对方，避免把协议时序写死进每个脚本。
 */
const path = require('node:path')
const Zmodem = require('zmodem.js')

const ROOT = path.join(__dirname, '..', '..')
const debug = (...args) => {
  if (process.env.ZM_DEBUG) console.error('[zmodem]', ...args)
}

/*
 * zmodem.js 的 ZDLE 解码假设「转义字节 = 原值 ^ 0x40」，但标准表里
 * DEL(0x7f) 和 0xff 分别编码成 0x6c/0x6d，不能按 XOR 还原。lrzsz 与
 * zmodem2 都用标准表，所以这里只给测试对端补上这两个映射。
 */
if (!Zmodem.ZDLE.__portix_standard_decode) {
  Zmodem.ZDLE.decode = function decode(octets) {
    for (let index = octets.length - 1; index >= 0; index--) {
      if (octets[index] !== 0x18) continue
      const escaped = octets[index + 1]
      const decoded = escaped === 0x6c ? 0x7f : escaped === 0x6d ? 0xff : escaped - 0x40
      octets.splice(index, 2, decoded)
    }
    return octets
  }
  Zmodem.ZDLE.__portix_standard_decode = true
}

function loadNative() {
  return require(
    path.join(ROOT, 'native', 'bin', `portix-native.${process.platform}-${process.arch}.node`)
  )
}

function newQueue() {
  return {
    bytes: [],
    push(chunk) {
      this.bytes.push(...Array.from(chunk))
    },
    take() {
      return this.bytes.splice(0)
    },
    get length() {
      return this.bytes.length
    }
  }
}

function drainNative(session, input, sink, state, onResult) {
  let result = session.feed(input)
  const write = () => {
    if (result.toServer.length > 0) sink.push(result.toServer)
    if (result.direction) state.direction = result.direction
    if (result.error) state.error = result.error
    if (result.done) state.done = true
    if (onResult) onResult(result)
  }
  write()
  while (result.readRequest) {
    const request = result.readRequest
    const next = state.takeData(request.offset, request.maxLen)
    result = session.submitFile(next)
    write()
  }
  return result
}

/**
 * 接收方向：远端 zmodem.js 作为发送方（sz）。
 *
 * @param {object} options
 * @param {Array<{name:string,data:Buffer,mtime?:Date,mode?:number}>} options.files
 * @param {boolean} [options.accept] false 表示 skip
 * @param {number} [options.chunk]
 * @param {(offset:number)=>void} [options.onOffer] 可选：在 accept 前决定 offset
 */
async function receiveFromPeer({
  files,
  accept = true,
  chunk = 1024,
  onOffer,
  native = loadNative()
}) {
  const session = new native.NativeZmodemSession()
  const toRust = newQueue()
  const toPeer = newQueue()
  const received = files.map(() => [])
  const state = {
    direction: null,
    error: null,
    done: false,
    offers: [],
    events: [],
    skips: [],
    writeIndex: 0,
    writeOffsets: [],
    takeData: () => {
      throw new Error('receive direction should not request file data')
    }
  }

  const zrq = Zmodem.Header.build('ZRQINIT', [0, 0, 0, 0])
  const first = session.feed(Buffer.from(zrq.to_hex()))
  if (first.direction !== 'receive') throw new Error(`expected receive, got ${first.direction}`)
  const zrinit = Zmodem.Header.parse_hex(Array.from(first.toServer))

  let peer
  let offerIndex = 0
  let transferPromise = Promise.resolve()
  peer = new Zmodem.Session.Send(zrinit)
  /*
   * zmodem.js 每个 offer 前都会用 ZSINIT 协商转义；zmodem2 只在会话起点
   * 接受 ZSINIT，第二次 offer 会卡在等 ZACK。真实 lrzsz 只在会话起点发
   * 一次，所以测试端标记「已协商」，后续 offer 直接发数据。
   */
  peer._got_ZSINIT_ZACK = true
  peer.set_sender((octets) => toRust.push(octets))

  const startOffer = () => {
    const file = files[offerIndex]
    if (!file) return
    state.transferSettled = false
    state.currentOffset = 0
    transferPromise = peer
      .send_offer({
        name: file.name,
        size: file.data.length,
        mtime: file.mtime ?? new Date(1700000000 * 1000),
        mode: file.mode ?? 0o100644
      })
      .then((transfer) => {
        if (!transfer) {
          state.skips.push(file.name)
          return
        }
        const start = state.currentOffset ?? 0
        debug('transfer start', start, 'reported', transfer._file_offset)
        /*
         * zmodem.js 的 Transfer 记住了 ZRPOS 偏移，但实际发 ZDATA 的
         * session._file_offset 没同步；续传测试里补上，避免它从 0 发。
         */
        peer._file_offset = start
        for (let offset = start; offset < file.data.length; offset += chunk) {
          transfer.send(file.data.subarray(offset, offset + chunk))
        }
        debug('peer sending file', file.name, file.data.length)
        return transfer.end().then(() => debug('peer end resolved', file.name))
      })
      .then(() => {
        state.transferSettled = true
      })
      .catch((err) => {
        state.error = state.error || String(err)
        state.transferSettled = true
      })
  }

  const handleEvents = (events) => {
    for (const event of events) {
      state.events.push(event)
      if (event.kind === 'offer') {
        state.offers.push(event.file)
        if (!accept) {
          const skip = session.skipReceive()
          if (skip.toServer.length > 0) toPeer.push(skip.toServer)
          continue
        }
        const offset = onOffer ? onOffer(event.file, offerIndex) : 0
        state.currentOffset = offset
        const accepted = session.acceptReceive(offset)
        if (accepted.toServer.length > 0) toPeer.push(accepted.toServer)
        debug('accepted offer', event.file.name, 'offset', offset, 'wire', accepted.toServer.length)
        state.writeIndex = offerIndex
      }
    }
  }

  startOffer()
  let guard = 0
  let idle = 0
  while (guard++ < 100000) {
    let moved = false
    if (toRust.length > 0) {
      const input = toRust.take()
      debug('rust.feed', input.length)
      if (process.env.ZM_DEBUG === '2') {
        debug('rust.hex', Buffer.from(input.slice(0, 24)).toString('hex'))
      }
      const result = session.feed(Buffer.from(input))
      debug('rust.result', result.direction, result.events.map((event) => event.kind), 'wire', result.toServer.length)
      moved = true
      if (result.direction) state.direction = result.direction
      if (result.error) state.error = result.error
      // 每个 fileWritten 都可能继续吐出下一块，必须循环排空，不能只看第一份结果。
      const pending = [result]
      while (pending.length > 0) {
        const current = pending.shift()
        if (current.toServer.length > 0) toPeer.push(current.toServer)
        handleEvents(current.events)
        for (const write of current.fileWrites) {
          state.writeOffsets.push(write.offset)
          received[state.writeIndex].push(Buffer.from(write.data))
          pending.push(session.fileWritten(write.data.length))
        }
        if (current.done) state.done = true
      }
    }

    if (toPeer.length > 0) {
      const input = toPeer.take()
      try {
        debug('peer.consume', input.length)
        peer.consume(input)
        debug('peer header', peer._last_header_name, 'settled', state.transferSettled)
        moved = true
      } catch (err) {
        state.error = String(err)
        break
      }
    }

    // send_offer 的 promise 在 ZRPOS/ZSKIP 到达后 resolve；推进下一个文件。
    if (state.transferSettled) {
      state.transferSettled = false
      moved = true
      offerIndex += 1
      if (offerIndex < files.length) {
        startOffer()
      } else if (!state.closed) {
        state.closed = true
        try {
          // close() 会先写 ZFIN，等 native 的 ZFIN 回包；不能在泵字节的循环里 await，
          // 否则没人继续把 toRust 送给 native，双方会一起卡住。
          state.closePromise = peer.close().catch((err) => {
            state.error = state.error || String(err)
          })
        } catch (err) {
          state.error = state.error || String(err)
        }
      }
    }

    if (!moved) {
      idle += 1
      if (state.done && peer.has_ended()) break
      if (idle > 20) break
      await new Promise((resolve) => setImmediate(resolve))
      continue
    }
    idle = 0
    if (toRust.length === 0 && toPeer.length === 0) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  session.close()
  return {
    ...state,
    received: received.map((parts) => Buffer.concat(parts)),
    peerEnded: peer.has_ended()
  }
}

/**
 * 发送方向：远端 zmodem.js 作为接收方（rz）。
 */
async function sendToPeer({ files, chunk = 1024, native = loadNative() }) {
  const session = new native.NativeZmodemSession()
  const toRust = newQueue()
  const toPeer = newQueue()
  const received = files.map(() => [])
  const state = {
    direction: null,
    error: null,
    done: false,
    events: [],
    sends: 0
  }

  const zrinit = Zmodem.Header.build('ZRINIT', ['CANFDX', 'CANOVIO', 'CANBRK', 'CANFC32'])
  const first = session.feed(Buffer.from(zrinit.to_hex()))
  if (first.direction !== 'send') throw new Error(`expected send, got ${first.direction}`)
  if (first.toServer.length > 0) toPeer.push(first.toServer)

  const peer = new Zmodem.Session.Receive()
  let peerFile = 0
  peer.set_sender((octets) => toRust.push(octets))
  peer.on('offer', (offer) => {
    debug('peer offer', offer.get_details().name, 'index', peerFile)
    const target = received[peerFile]
    offer
      .accept({ on_input: (payload) => target.push(Buffer.from(payload)) })
      .catch((err) => {
        state.error = state.error || String(err)
      })
  })
  peer.on('file_end', () => {
    debug('peer file_end -> index', peerFile + 1)
    peerFile += 1
  })
  peer.on('session_end', () => {
    state.peerEnded = true
  })
  peer.start()

  let fileOffset = 0
  const takeData = (offset, maxLen) => {
    const file = files[peerFile]
    if (!file) return Buffer.alloc(0)
    fileOffset = Math.max(fileOffset, offset)
    const end = Math.min(offset + Math.min(maxLen, chunk), file.data.length)
    return file.data.subarray(offset, end)
  }

  const start = session.startSend(
    files.map((file) => ({
      name: file.name,
      size: file.data.length,
      mtime: file.mtime,
      mode: file.mode ?? 0o100644
    }))
  )
  if (start.toServer.length > 0) toPeer.push(start.toServer)
  let result = start
  const drainRead = (from) => {
    result = from
    while (result.readRequest) {
      const request = result.readRequest
      debug('read request', request.offset, request.maxLen, 'peerFile', peerFile)
      const next = session.submitFile(takeData(request.offset, request.maxLen))
      if (next.toServer.length > 0) toPeer.push(next.toServer)
      state.events.push(...next.events)
      result = next
    }
  }
  drainRead(start)

  let guard = 0
  let idle = 0
  while (guard++ < 100000) {
    let moved = false
    if (toPeer.length > 0) {
      const input = toPeer.take()
      try {
        peer.consume(input)
        moved = true
      } catch (err) {
        state.error = String(err)
        break
      }
    }
    if (toRust.length > 0) {
      const input = toRust.take()
      const fres = session.feed(Buffer.from(input))
      state.direction = fres.direction ?? state.direction
      if (fres.error) state.error = fres.error
      state.events.push(...fres.events)
      if (fres.toServer.length > 0) toPeer.push(fres.toServer)
      drainRead({ ...fres })
      if (fres.done) state.done = true
      moved = true
    }
    if (state.done && peer.has_ended()) break
    if (!moved) {
      idle += 1
      // 对端（zmodem.js）收到末尾 ZCRCW 不回 ACK，按桥接层看门狗的方式推进。
      if (idle > 1 && !state.done) {
        const tick = session.timeout()
        if (tick.toServer.length > 0) {
          toPeer.push(tick.toServer)
          state.timeouts = (state.timeouts ?? 0) + 1
        }
        if (tick.done) state.done = true
        if (tick.toServer.length > 0) continue
      }
      if (idle > 6) break
      await new Promise((resolve) => setImmediate(resolve))
      continue
    }
    idle = 0
    if (toRust.length === 0 && toPeer.length === 0) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  session.close()
  return {
    ...state,
    received: received.map((parts) => Buffer.concat(parts))
  }
}

module.exports = { loadNative, receiveFromPeer, sendToPeer, ROOT }
