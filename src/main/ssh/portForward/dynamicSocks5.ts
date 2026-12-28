import net from 'node:net'
import type { Duplex } from 'node:stream'
import type { Client } from 'ssh2'
import type { TunnelConfig } from '@shared/types'
import type { HandleSocks5Fn, TunnelRuntime } from './types'

/*
 * -D 的并发上限。
 *
 * -D 是个**无认证的本地 SOCKS5 端口**，本机任何进程（包括浏览器扩展、来路不明的
 * 小工具）都能连。原先每来一个连接就 net 一个 socket、握手成功再 forwardOut 一条
 * SSH channel，两层都没有闸门：几千个连接就能把本进程的 fd 与对端的 MaxSessions
 * 一起打满，正常隧道随之全部失败。256 足够覆盖浏览器并发建连的峰值（Chrome 单
 * 域名 6 条，几十个标签页也就上百），超出的直接断开而不是排队 —— 排队会让攻击者
 * 用极低带宽占满名额。
 */
const MAX_DYNAMIC_SOCKS = 256

export function startDynamic(
  runtime: TunnelRuntime,
  config: TunnelConfig,
  client: Client,
  handleSocks5: HandleSocks5Fn,
  emit: (runtime: TunnelRuntime) => void
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false

    const server = net.createServer((socket) => {
      /*
       * 先判上限再登记：超限的连接立刻掐掉，不给它握手机会。
       * 用 sockets.size 而不是 connectionCount —— 后者统计的是「握手成功的 channel」，
       * 挡不住只建连、不发数据的堆积。
       */
      if (runtime.sockets.size >= MAX_DYNAMIC_SOCKS) {
        socket.destroy()
        return
      }
      runtime.sockets.add(socket)
      socket.on('close', () => runtime.sockets.delete(socket))

      // handleSocks5 内部自带错误兜底与协议处理
      handleSocks5(socket, {
        open: (host, port) =>
          new Promise<Duplex>((resolve, reject) => {
            if (runtime.stale) return reject(new Error('隧道已停止'))
            client.forwardOut('127.0.0.1', 0, host, port, (err, channel) => {
              if (err) return reject(err)
              if (runtime.stale) {
                try {
                  channel.destroy()
                } catch {
                  /* ignore */
                }
                return reject(new Error('隧道已停止'))
              }
              resolve(channel)
            })
          }),
        onOpen: (channel) => {
          if (runtime.stale) {
            try {
              channel.destroy()
            } catch {
              /* ignore */
            }
            return
          }
          runtime.connectionCount += 1
          runtime.channels.add(channel)
          channel.on('close', () => runtime.channels.delete(channel))
        }
      })
    })

    server.on('error', (err: NodeJS.ErrnoException) => {
      const message =
        err.code === 'EADDRINUSE'
          ? '本机端口 ' + config.bindPort + ' 已被占用'
          : err.code === 'EACCES'
            ? '无权限监听 ' + config.bindHost + ':' + config.bindPort
            : '监听失败：' + err.message
      try {
        server.close()
      } catch {
        /* ignore */
      }
      runtime.server = undefined
      if (!settled) {
        settled = true
        reject(new Error(message))
      } else {
        runtime.status = 'error'
        runtime.error = message
        emit(runtime)
      }
    })

    server.listen(config.bindPort, config.bindHost, () => {
      settled = true
      runtime.server = server
      const addr = server.address()
      if (addr && typeof addr === 'object') runtime.actualPort = addr.port
      resolve()
    })
  })
}
