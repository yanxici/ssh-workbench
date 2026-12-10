import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { handleSocks5 } from '../../src/main/util/socks5'

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const cleanups: Array<() => Promise<void> | void> = []

function trackServer(server: net.Server): void {
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
  )
}

function trackSocket(socket: net.Socket): void {
  cleanups.push(() => {
    if (!socket.destroyed) socket.destroy()
  })
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

function makeReader(socket: net.Socket): (count: number) => Promise<Buffer> {
  let buf = Buffer.alloc(0)
  const waiters: Array<{ n: number; resolve: (buf: Buffer) => void }> = []
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (const waiter of [...waiters]) {
      if (buf.length >= waiter.n) {
        const out = buf.subarray(0, waiter.n)
        buf = buf.subarray(waiter.n)
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve(out)
      }
    }
  })
  return (count: number) =>
    new Promise<Buffer>((resolve, reject) => {
      if (buf.length >= count) {
        const out = buf.subarray(0, count)
        buf = buf.subarray(count)
        resolve(out)
        return
      }
      const waiter = { n: count, resolve }
      waiters.push(waiter)
      setTimeout(() => {
        const idx = waiters.indexOf(waiter)
        if (idx >= 0) {
          waiters.splice(idx, 1)
          reject(new Error(`等待 ${count} 字节超时`))
        }
      }, 2500)
    })
}

function listen(server: net.Server): Promise<number> {
  trackServer(server)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve(addr.port)
    })
  })
}

async function startOrigin(): Promise<{
  server: net.Server
  port: number
  conns: Array<{ socket: net.Socket; read: (count: number) => Promise<Buffer> }>
}> {
  const conns: Array<{ socket: net.Socket; read: (count: number) => Promise<Buffer> }> = []
  const server = net.createServer((socket) => {
    trackSocket(socket)
    socket.on('error', () => undefined)
    conns.push({ socket, read: makeReader(socket) })
  })
  const port = await listen(server)
  return { server, port, conns }
}

async function startSocksServer(originPort: number): Promise<{
  server: net.Server
  port: number
  targets: Array<{ host: string; port: number }>
}> {
  const targets: Array<{ host: string; port: number }> = []
  const server = net.createServer((socket) => {
    trackSocket(socket)
    handleSocks5(socket, {
      open: (host, port) => {
        targets.push({ host, port })
        return new Promise((resolve, reject) => {
          const up = net.connect(originPort, '127.0.0.1')
          trackSocket(up)
          up.once('connect', () => resolve(up))
          up.once('error', reject)
        })
      }
    })
  })
  const port = await listen(server)
  return { server, port, targets }
}

function connect(port: number): Promise<net.Socket> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => resolve(socket))
    trackSocket(socket)
  })
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const val = fn()
    if (val !== undefined) return val
    await delay(20)
  }
  throw new Error('waitFor 超时')
}

describe('handleSocks5', () => {
  it('IPv4 CONNECT 全流程与双向数据透传', async () => {
    const origin = await startOrigin()
    const { port, targets } = await startSocksServer(origin.port)
    const sock = await connect(port)
    const read = makeReader(sock)

    sock.write(Buffer.from([0x05, 0x01, 0x00]))
    const greet = await read(2)
    expect([greet[0], greet[1]]).toEqual([0x05, 0x00])

    sock.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0x7f, 0x00, 0x00, 0x01, 0x1f, 0x90]))
    const rep = await read(10)
    expect([rep[0], rep[1]]).toEqual([0x05, 0x00])
    expect(targets).toEqual([{ host: '127.0.0.1', port: 8080 }])

    const up = await waitFor(() => origin.conns[0])
    sock.write(Buffer.from('ping-from-client'))
    expect((await up.read(16)).toString()).toBe('ping-from-client')

    up.socket.write(Buffer.from('pong-from-tunnel'))
    expect((await read(16)).toString()).toBe('pong-from-tunnel')
  })

  it('域名 ATYP (0x03) 解析正确', async () => {
    const origin = await startOrigin()
    const { port, targets } = await startSocksServer(origin.port)
    const sock = await connect(port)
    const read = makeReader(sock)

    sock.write(Buffer.from([0x05, 0x01, 0x00]))
    await read(2)
    const domain = Buffer.from('example.com', 'utf8')
    sock.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]),
        domain,
        Buffer.from([0x01, 0xbb])
      ])
    )
    const rep = await read(10)
    expect(rep[1]).toBe(0x00)
    expect(targets).toEqual([{ host: 'example.com', port: 443 }])
  })

  it('握手与首包负载同帧到达（含 >4KB 大首包）前导数据不丢失', async () => {
    const origin1 = await startOrigin()
    const srv1 = await startSocksServer(origin1.port)
    const sock1 = await connect(srv1.port)
    const read1 = makeReader(sock1)
    const domain = Buffer.from('db.internal', 'utf8')
    sock1.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x05, 0x01, 0x00, 0x03, domain.length]),
        domain,
        Buffer.from([0x1a, 0x0b]),
        Buffer.from('early-payload')
      ])
    )
    expect((await read1(2))[1]).toBe(0x00)
    expect((await read1(10))[1]).toBe(0x00)
    const up1 = await waitFor(() => origin1.conns[0])
    expect((await up1.read(13)).toString()).toBe('early-payload')

    const origin2 = await startOrigin()
    const srv2 = await startSocksServer(origin2.port)
    const sock2 = await connect(srv2.port)
    const read2 = makeReader(sock2)
    const payload = Buffer.alloc(8192, 0x61)
    sock2.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00]),
        Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x1f, 0x90]),
        payload
      ])
    )
    expect((await read2(2))[1]).toBe(0x00)
    expect((await read2(10))[1]).toBe(0x00)
    const up2 = await waitFor(() => origin2.conns[0])
    expect((await up2.read(payload.length)).equals(payload)).toBe(true)
  })

  it('不支持的命令、无可用认证方式、目标不可达与客户端 RST 防护', async () => {
    const origin = await startOrigin()
    const { port, targets } = await startSocksServer(origin.port)

    const bindSock = await connect(port)
    const readBind = makeReader(bindSock)
    bindSock.write(Buffer.from([0x05, 0x01, 0x00]))
    await readBind(2)
    bindSock.write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0x7f, 0x00, 0x00, 0x01, 0x00, 0x50]))
    expect((await readBind(10))[1]).toBe(0x07)
    expect(targets).toHaveLength(0)

    const authSock = await connect(port)
    const readAuth = makeReader(authSock)
    authSock.write(Buffer.from([0x05, 0x01, 0x02]))
    const authRes = await readAuth(2)
    expect([authRes[0], authRes[1]]).toEqual([0x05, 0xff])

    const unreachableSrv = net.createServer((socket) => {
      trackSocket(socket)
      handleSocks5(socket, { open: () => Promise.reject(new Error('unreachable')) })
    })
    const unreachablePort = await listen(unreachableSrv)
    const unSock = await connect(unreachablePort)
    const readUn = makeReader(unSock)
    unSock.write(Buffer.from([0x05, 0x01, 0x00]))
    await readUn(2)
    unSock.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0x0a, 0x00, 0x00, 0x01, 0x00, 0x16]))
    expect((await readUn(10))[1]).toBe(0x05)

    const rstSock = await connect(port)
    const readRst = makeReader(rstSock)
    rstSock.write(Buffer.from([0x05, 0x01, 0x00]))
    await readRst(2)
    rstSock.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0x7f, 0x00, 0x00, 0x01, 0x1f, 0x90]))
    await readRst(10)
    await waitFor(() => origin.conns[0])
    rstSock.destroy()
    await delay(100)
  })
})
