import net from 'node:net'
import type { Client, ClientChannel, TcpConnectionDetails } from 'ssh2'
import type { TunnelConfig } from '@shared/types'
import type { ReverseHandler, TcpDispatcher, TunnelRuntime } from './types'

/** 去掉 IPv6 方括号与 IPv4-mapped 前缀，统一小写 */
function stripHostNoise(host: string | undefined): string {
  let h = (host ?? '').trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  if (h.startsWith('::ffff:')) h = h.slice(7)
  return h
}

/**
 * 绑定地址归一：空 / * / 0.0.0.0 / :: 都表示「所有地址」，返回空串。
 *
 * 回环名一律折成 127.0.0.1：服务端可能把同一个监听报成 localhost、::1 或
 * 127.0.0.1，不折成同一个值，配置里写 localhost 的 -R 会永远匹配不上。
 */
function normalizeBindHost(host: string | undefined): string {
  const h = stripHostNoise(host)
  if (!h || h === '*' || h === '0.0.0.0' || h === '::') return ''
  if (h === 'localhost' || h === '::1') return '127.0.0.1'
  return h
}

/**
 * 每个 SSH 客户端只注册一个 'tcp connection' 分派器。
 *
 * 之前每条 -R 隧道各挂一个监听器、各自判断「不是我就 reject」：GatewayPorts 下
 * 两条 -R 完全可以绑同端口的不同地址（0.0.0.0 与 127.0.0.1），先注册的那个会把
 * 发往另一条隧道的连接先 reject 掉，正常流量当场被掐断；即便都命中还会重复
 * accept/reject，服务端收到矛盾响应。改成单监听器两轮匹配（先精确地址、后通配
 * 地址），全部不命中才 reject 一次。
 */
const dispatchers = new WeakMap<Client, TcpDispatcher>()

export function addReverseHandler(client: Client, handler: ReverseHandler): void {
  let dispatcher = dispatchers.get(client)
  if (!dispatcher) {
    const handlers = new Set<ReverseHandler>()
    const listener = (
      details: TcpConnectionDetails,
      accept: () => ClientChannel,
      reject: () => void
    ): void => {
      /*
       * 「上报了 0.0.0.0」与「压根没上报」必须分开：两种情况归一后都是空串，
       * 混在一起时一个精确绑定 127.0.0.1 的 handler 会把发往 0.0.0.0 的
       * 连接先抢走（也就是抢走了另一个隧道的全部流量）。
       */
      const destReported = stripHostNoise(details.destIP) !== ''
      const got = normalizeBindHost(details.destIP)
      let wildcard: ReverseHandler | undefined
      for (const h of handlers) {
        if (h.port !== details.destPort) continue
        // 精确地址优先；服务端没上报 destIP 时无处可比，退化成放行（同原逻辑）
        if (h.bindHost !== '' && (!destReported || got === h.bindHost)) {
          h.open(accept, reject)
          return
        }
        if (h.bindHost === '' && !wildcard) wildcard = h
      }
      if (wildcard) {
        wildcard.open(accept, reject)
        return
      }
      try {
        reject()
      } catch {
        /* 已被处理 */
      }
    }
    dispatcher = { handlers, listener }
    dispatchers.set(client, dispatcher)
    client.on('tcp connection', listener)
  }
  dispatcher.handlers.add(handler)
}

export function removeReverseHandler(client: Client, handler: ReverseHandler): void {
  const dispatcher = dispatchers.get(client)
  if (!dispatcher) return
  dispatcher.handlers.delete(handler)
  if (dispatcher.handlers.size > 0) return
  try {
    client.removeListener('tcp connection', dispatcher.listener)
  } catch {
    /* ignore */
  }
  dispatchers.delete(client)
}

export function startRemote(
  runtime: TunnelRuntime,
  config: TunnelConfig,
  client: Client
): Promise<void> {
  if (!config.targetHost || !config.targetPort) {
    throw new Error('远程转发需要填写本机目标地址与端口')
  }
  const { targetHost, targetPort } = config

  return new Promise<void>((resolve, reject) => {
    client.forwardIn(config.bindHost, config.bindPort, (err, port) => {
      if (err) {
        reject(
          new Error(
            '远端绑定 ' +
              config.bindHost +
              ':' +
              config.bindPort +
              ' 失败：' +
              err.message +
              '（部分设备未开启 GatewayPorts 或端口受限）'
          )
        )
        return
      }

      runtime.remoteBind = { host: config.bindHost, port }
      runtime.actualPort = port

      /*
       * 同一客户端上可能挂多个 -R 隧道，交给分派器按 destPort + 绑定地址选人。
       * 分派器只在全部隧道都不匹配时 reject 一次（早退不 reject 会漏通道），
       * 命中后这里只管开本地连接。
       */
      const handler: ReverseHandler = {
        bindHost: normalizeBindHost(config.bindHost),
        port,
        open: (accept, rejectConn) => {
          /*
           * accepted 之后不能再 reject：accept() 已经把通道交给 ssh2，
           * 迟到的 error（本地目标连上后又断）再 reject 一次，服务端会收到
           * 一个已经作废的响应，那条连接在两边的状态从此对不上。
           */
          let accepted = false
          const local = net.connect({ host: targetHost, port: targetPort })
          runtime.sockets.add(local)
          local.on('error', () => {
            runtime.sockets.delete(local)
            // connect 回调里先查 runtime.stale / 已销毁：隧道停止后建出来的连接没人收
            if (accepted || runtime.stale) return
            try {
              rejectConn()
            } catch {
              /* ignore */
            }
          })
          local.on('close', () => runtime.sockets.delete(local))

          local.on('connect', () => {
            if (runtime.stale || local.destroyed) {
              local.destroy()
              if (!accepted) {
                try {
                  rejectConn()
                } catch {
                  /* ignore */
                }
              }
              return
            }
            let channel: ClientChannel
            try {
              channel = accept()
            } catch {
              local.destroy()
              return
            }
            accepted = true
            runtime.connectionCount += 1
            runtime.channels.add(channel)
            channel.on('close', () => {
              runtime.channels.delete(channel)
              local.destroy()
            })
            channel.on('error', () => local.destroy())
            local.pipe(channel)
            channel.pipe(local)
            local.on('close', () => {
              try {
                channel.end()
              } catch {
                /* ignore */
              }
            })
          })
        }
      }

      addReverseHandler(client, handler)
      runtime.reverseHandler = handler
      resolve()
    })
  })
}
