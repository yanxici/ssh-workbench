import net from 'node:net'
import type { Client } from 'ssh2'
import type { TunnelConfig } from '@shared/types'
import type { TunnelRuntime } from './types'

export function startLocal(
  runtime: TunnelRuntime,
  config: TunnelConfig,
  client: Client,
  bindPort: number,
  emit: (runtime: TunnelRuntime) => void
): Promise<void> {
  if (!config.targetHost || !config.targetPort) {
    throw new Error('本地转发需要填写目标地址与端口')
  }
  const { targetHost, targetPort } = config

  return new Promise<void>((resolve, reject) => {
    let settled = false

    const server = net.createServer((socket) => {
      runtime.sockets.add(socket)
      socket.on('close', () => runtime.sockets.delete(socket))
      socket.on('error', () => socket.destroy())

      client.forwardOut(
        socket.remoteAddress ?? '127.0.0.1',
        socket.remotePort ?? 0,
        targetHost,
        targetPort,
        (err, channel) => {
          if (err) {
            socket.destroy()
            return
          }
          /*
           * forwardOut 是一次往返，回来时本地这段连接很可能已经没了
           * （客户端连上又立刻断开、curl 超时、隧道刚被停）。
           * 此时再把 channel 接上去就是一条无人读的 SSH 通道：数据堆在
           * ssh2 的缓冲里，远端还占着一条 connection，直到超时。
           */
          if (runtime.stale || socket.destroyed || !socket.writable) {
            try {
              channel.end()
            } catch {
              /* ignore */
            }
            socket.destroy()
            return
          }
          runtime.connectionCount += 1
          runtime.channels.add(channel)
          channel.on('close', () => {
            runtime.channels.delete(channel)
            socket.destroy()
          })
          channel.on('error', () => socket.destroy())
          socket.pipe(channel)
          channel.pipe(socket)
          socket.on('close', () => {
            try {
              channel.end()
            } catch {
              /* ignore */
            }
          })
        }
      )
    })

    server.on('error', (err: NodeJS.ErrnoException) => {
      const message =
        err.code === 'EADDRINUSE'
          ? '本机端口 ' + bindPort + ' 已被占用'
          : err.code === 'EACCES'
            ? '无权限监听 ' + config.bindHost + ':' + bindPort
            : '监听失败：' + err.message
      try {
        server.close()
      } catch {
        /* ignore */
      }
      runtime.server = undefined
      if (!settled) {
        settled = true
        // 保留 errno：临时转发要靠它区分「端口被占，回退到随机端口」与真正的失败
        const wrapped = new Error(message) as NodeJS.ErrnoException
        wrapped.code = err.code
        reject(wrapped)
      } else {
        runtime.status = 'error'
        runtime.error = message
        emit(runtime)
      }
    })

    server.listen(bindPort, config.bindHost, () => {
      settled = true
      runtime.server = server
      // bindPort 为 0 时真实端口由系统分配，只能从 address() 读回来
      const addr = server.address()
      if (addr && typeof addr === 'object') runtime.actualPort = addr.port
      resolve()
    })
  })
}

/** 临时转发的监听：优先 requested，撞端口或特权不足就退到系统分配 */
export async function listenEphemeral(
  runtime: TunnelRuntime,
  config: TunnelConfig,
  client: Client,
  requested: number,
  emit: (runtime: TunnelRuntime) => void
): Promise<void> {
  const preferred = Number.isInteger(requested) && requested >= 1024 ? requested : 0
  try {
    await startLocal(runtime, config, client, preferred, emit)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    const retriable = preferred !== 0 && (code === 'EADDRINUSE' || code === 'EACCES')
    if (!retriable) throw err
    config.bindPort = 0
    await startLocal(runtime, config, client, 0, emit)
  }
  const actual = runtime.actualPort ?? preferred
  runtime.actualPort = actual
  if (runtime.ephemeralConfig) runtime.ephemeralConfig.bindPort = actual
}
