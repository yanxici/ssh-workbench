import crypto from 'node:crypto'
import net from 'node:net'
import { Client, Server } from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { connectViaHttpConnect, connectViaSocks5 } from '../../src/main/util/proxySockets'
import { handleSocks5 } from '../../src/main/util/socks5'

const cleanups: Array<() => Promise<void> | void> = []

function trackServer(server: net.Server | Server): void {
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

function listen(server: net.Server | Server): Promise<number> {
  trackServer(server)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve(addr.port)
    })
  })
}

function connectReady(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1')
    trackSocket(sock)
    sock.once('connect', () => resolve(sock))
    sock.once('error', reject)
  })
}

async function startTarget(): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer((socket) => {
    trackSocket(socket)
    socket.on('error', () => undefined)
    socket.on('data', () => socket.write('OK'))
  })
  const port = await listen(server)
  return { server, port }
}

describe('proxySockets (SOCKS5 & HTTP CONNECT)', () => {
  it('SOCKS5 客户端无认证建链并正常双向通信', async () => {
    const target = await startTarget()
    const proxy = net.createServer((socket) => {
      trackSocket(socket)
      handleSocks5(socket, { open: () => connectReady(target.port) })
    })
    const proxyPort = await listen(proxy)

    const socket = await connectViaSocks5({
      proxyHost: '127.0.0.1',
      proxyPort,
      targetHost: '127.0.0.1',
      targetPort: target.port
    })
    trackSocket(socket)

    const echo = await new Promise<string>((resolve) => {
      socket.once('data', (chunk) => resolve(chunk.toString()))
      socket.write('ping')
    })
    expect(echo).toBe('OK')
  })

  it('SOCKS5 目标不可达与认证失败报错清晰', async () => {
    const rejectProxy = net.createServer((socket) => {
      trackSocket(socket)
      handleSocks5(socket, { open: () => Promise.reject(new Error('refused')) })
    })
    const rejectPort = await listen(rejectProxy)

    await expect(
      connectViaSocks5({
        proxyHost: '127.0.0.1',
        proxyPort: rejectPort,
        targetHost: 'nope.internal',
        targetPort: 22
      })
    ).rejects.toThrow(/拒绝/)

    const authProxy = net.createServer((socket) => {
      trackSocket(socket)
      socket.once('data', () => {
        socket.write(Buffer.from([0x05, 0x02]))
        socket.once('data', () => socket.write(Buffer.from([0x01, 0x01])))
      })
    })
    const authPort = await listen(authProxy)

    await expect(
      connectViaSocks5({
        proxyHost: '127.0.0.1',
        proxyPort: authPort,
        username: 'u',
        password: 'wrong',
        targetHost: '127.0.0.1',
        targetPort: 22
      })
    ).rejects.toThrow(/认证失败/)
  })

  it('HTTP CONNECT 建链成功可写，且 407 响应正确拒绝', async () => {
    const target = await startTarget()
    const proxy = net.createServer((socket) => {
      trackSocket(socket)
      let buf = Buffer.alloc(0)
      const onHandshake = (chunk: Buffer): void => {
        buf = Buffer.concat([buf, chunk])
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) return
        socket.removeListener('data', onHandshake)
        const rest = buf.subarray(end + 4)
        const up = net.connect(target.port, '127.0.0.1')
        trackSocket(up)
        up.once('connect', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (rest.length > 0) up.write(rest)
          socket.pipe(up)
          up.pipe(socket)
        })
        up.on('error', () => socket.destroy())
      }
      socket.on('data', onHandshake)
    })
    const proxyPort = await listen(proxy)

    const socket = await connectViaHttpConnect({
      proxyHost: '127.0.0.1',
      proxyPort,
      targetHost: '127.0.0.1',
      targetPort: target.port
    })
    trackSocket(socket)
    const before = socket.bytesWritten
    socket.write('ping')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(socket.bytesWritten).toBeGreaterThanOrEqual(before + 4)

    const denyProxy = net.createServer((sock) => {
      trackSocket(sock)
      sock.once('data', () => {
        sock.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      })
    })
    const denyPort = await listen(denyProxy)
    await expect(
      connectViaHttpConnect({
        proxyHost: '127.0.0.1',
        proxyPort: denyPort,
        targetHost: '127.0.0.1',
        targetPort: 22
      })
    ).rejects.toThrow(/407/)
  })

  it('SOCKS5 与 HTTP CONNECT 粘包回归：回包与 SSH banner 同段时不丢字节', async () => {
    const banner = 'SSH-2.0-FakeTest_1.0\r\n'

    const socksProxy = net.createServer((socket) => {
      trackSocket(socket)
      let step = 0
      socket.on('data', () => {
        step += 1
        if (step === 1) {
          socket.write(Buffer.from([0x05, 0x00]))
          return
        }
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x16])
        socket.write(Buffer.concat([reply, Buffer.from(banner, 'ascii')]))
      })
    })
    const socksPort = await listen(socksProxy)
    const socksSocket = await connectViaSocks5({
      proxyHost: '127.0.0.1',
      proxyPort: socksPort,
      targetHost: '127.0.0.1',
      targetPort: 22
    })
    trackSocket(socksSocket)
    const gotSocks = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('<timeout>'), 1000)
      socksSocket.once('data', (chunk) => {
        clearTimeout(timer)
        resolve(chunk.toString('ascii'))
      })
    })
    expect(gotSocks).toBe(banner)

    const httpProxy = net.createServer((socket) => {
      trackSocket(socket)
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n' + banner)
      })
    })
    const httpPort = await listen(httpProxy)
    const httpSocket = await connectViaHttpConnect({
      proxyHost: '127.0.0.1',
      proxyPort: httpPort,
      targetHost: '127.0.0.1',
      targetPort: 22
    })
    trackSocket(httpSocket)
    const gotHttp = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('<timeout>'), 1000)
      httpSocket.once('data', (chunk) => {
        clearTimeout(timer)
        resolve(chunk.toString('ascii'))
      })
    })
    expect(gotHttp).toBe(banner)
  })

  it('真实 ssh2.Client 经 SOCKS5 隧道按 handshake -> ready 顺序完成握手', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const hostKey = privateKey.export({ type: 'pkcs1', format: 'pem' })
    const sshServer = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on('authentication', (ctx) => ctx.accept())
    })
    const sshPort = await listen(sshServer)

    const proxy = net.createServer((socket) => {
      trackSocket(socket)
      let step = 0
      socket.on('data', () => {
        step += 1
        if (step === 1) {
          socket.write(Buffer.from([0x05, 0x00]))
          return
        }
        if (step === 2) {
          socket.write(
            Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, (sshPort >> 8) & 0xff, sshPort & 0xff])
          )
          const up = net.connect(sshPort, '127.0.0.1')
          trackSocket(up)
          up.on('error', () => socket.destroy())
          up.pipe(socket)
          socket.pipe(up)
        }
      })
      socket.on('error', () => undefined)
    })
    const proxyPort = await listen(proxy)

    const sock = await connectViaSocks5({
      proxyHost: '127.0.0.1',
      proxyPort,
      targetHost: '127.0.0.1',
      targetPort: sshPort
    })
    trackSocket(sock)

    const client = new Client()
    cleanups.push(() => {
      client.end()
    })
    const events: string[] = []
    client.on('handshake', () => events.push('handshake'))
    client.on('ready', () => events.push('ready'))
    client.on('error', (err) => events.push('error:' + err.message))
    client.connect({ sock, username: 'u', password: 'p', readyTimeout: 4000 })

    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000)
      client.once('ready', () => {
        clearTimeout(timer)
        resolve(true)
      })
      client.once('error', () => {
        clearTimeout(timer)
        resolve(false)
      })
    })
    expect(ok).toBe(true)
    expect(events).toEqual(['handshake', 'ready'])
  })

  it('目标主机名注入防护与代理不可达报错', async () => {
    const leaks: string[] = []
    const proxy = net.createServer((socket) => {
      trackSocket(socket)
      socket.on('data', (chunk) => leaks.push(chunk.toString('latin1')))
    })
    const proxyPort = await listen(proxy)

    for (const evil of [
      'evil\r\nProxy-Authorization: Basic eA==',
      'a\r\n\r\nGET / HTTP/1.1',
      'x@y:1 '
    ]) {
      await expect(
        connectViaHttpConnect({
          proxyHost: '127.0.0.1',
          proxyPort,
          targetHost: evil,
          targetPort: 22,
          timeoutMs: 1500
        })
      ).rejects.toThrow(/非法字符/)

      await expect(
        connectViaSocks5({
          proxyHost: '127.0.0.1',
          proxyPort,
          targetHost: evil,
          targetPort: 22,
          timeoutMs: 1500
        })
      ).rejects.toThrow(/非法字符/)
    }
    expect(leaks).toHaveLength(0)

    await expect(
      connectViaSocks5({
        proxyHost: '127.0.0.1',
        proxyPort: 1,
        targetHost: '127.0.0.1',
        targetPort: 22,
        timeoutMs: 1500
      })
    ).rejects.toThrow(/无法连接/)
  })
})
