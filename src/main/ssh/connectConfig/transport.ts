import type { Client, ClientChannel, ConnectConfig } from 'ssh2'
import type { Duplex } from 'node:stream'
import type { ProxyConfig } from '@shared/types'
import { openProxySocket } from '../../util/proxySockets'
import { loadSsh2 } from '../ssh2Loader'

export const READY_TIMEOUT_MS = 15000

/**
 * 建立一条 SSH 连接并等待 ready。
 * @param sock 跳板链隧道流；直连时省略
 * @param onBanner 收到远端 banner 时回调（测试连接展示用）
 */
export function connectClient(
  cfg: ConnectConfig,
  sock?: Duplex,
  onBanner?: (banner: string) => void
): Promise<Client> {
  return new Promise((resolve, reject) => {
    const { Client } = loadSsh2()
    const client = new Client()
    let settled = false

    /*
     * 失败路径**不能** removeAllListeners：client.end() 之后 ssh2 仍可能把
     * 迟到的 'error'（延迟 RST、认证中途再报一次错）派发出来，没有监听器
     * 就是主进程级 uncaughtException。这里只摘掉自己那两个具名监听，再挂一个
     * 空监听兜底，把「关连接」这段时间里的一切错误吃掉。
     */
    const ignoreClosingError = (): void => {}
    const releaseSock = (): void => {
      if (!sock) return
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
    }

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      client.removeListener('ready', onReady)
      client.removeListener('error', onError)
      client.on('error', ignoreClosingError)
      try {
        client.end()
      } catch {
        /* ignore */
      }
      releaseSock()
      reject(err)
    }

    // 具名函数：ready 之后要摘掉的就是同一个引用（原来摘的是另一个匿名箭头，
    // 摘不掉，于是过期错误监听一直挂在已建好的连接上）
    function onReady(): void {
      clearTimeout(timer)
      if (settled) return
      settled = true
      client.removeListener('error', onError)
      client.removeListener('ready', onReady)
      /*
       * 交接期兜底监听：**不能**在 resolve 后留下 0 个 'error' 监听。
       *
       * 这里摘掉 onError 之后到调用方 wireClientEvents 挂上业务监听之间隔着微任务；
       * 而 ProxyJump 的跳板机 Client 被 push 进 record.jumpClients 后**全程**没人
       * 绑 'error' —— ssh2 的 Client 继承 EventEmitter，'error' 无监听时 emit 直接
       * 变 uncaughtException，主进程当场崩溃（跳板机网络抖动 / keepalive 超时
       * 都会走到这里）。testConnection 的 finally、endQuietly 的关闭期同理。
       *
       * 挂在这里而不是逐调用点补：所有拿到 Client 的路径都经过 onReady，
       * 一处兜住，兄弟文件不用各自记得。EventEmitter 会依次执行全部监听器，
       * 所以业务侧的 client.on('error', fn) 照常收到回调，不会被这里屏蔽。
       *
       * 受控兜底：当 listenerCount('error') === 1（即只有这个兜底监听）时，
       * 说明调用方尚未绑定或已移除业务 error 监听，记录 console.warn 而非静默吞掉；
       * 当已有业务监听时交由业务监听器处理，这里只防止 Node 抛出 uncaughtException。
       */
      const onUnhandledRuntimeError = (err: Error): void => {
        if (client.listenerCount('error') === 1) {
          console.warn('[ssh] unhandled client runtime error:', err.message)
        }
      }
      client.on('error', onUnhandledRuntimeError)
      resolve(client)
    }
    function onError(err: Error): void {
      fail(err)
    }

    /* 定时器只创建一次：声明在这里是为了让上面几个闭包都能按 const 引用它 */
    const timer = setTimeout(
      () => fail(new Error(`连接超时（${READY_TIMEOUT_MS / 1000}s）`)),
      READY_TIMEOUT_MS
    )

    if (onBanner) client.on('banner', (msg: string) => onBanner(msg.trim()))

    client.once('ready', onReady)
    client.once('error', onError)

    // 兼容走 keyboard-interactive 的设备（dropbear / 部分嵌入式 SSH）
    if (cfg.password) {
      client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => {
        finish(prompts.map(() => cfg.password as string))
      })
    }

    try {
      client.connect(sock ? { ...cfg, sock } : cfg)
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/**
 * 直连（或经代理）建立 SSH 连接。
 * 配置了 SOCKS5 / HTTP 代理时，先完成代理握手拿到隧道 socket，再交给 ssh2 承载 SSH 协议。
 */
export async function connectWithOptionalProxy(
  cfg: ConnectConfig,
  params: {
    host: string
    port: number
    proxy?: ProxyConfig
    /** 代理密码（来自凭据保险箱；proxy.password 为空时使用） */
    proxyPassword?: string
    onBanner?: (banner: string) => void
  }
): Promise<Client> {
  const proxy = params.proxy
  if (proxy && (proxy.type === 'socks5' || proxy.type === 'http') && proxy.host) {
    let sock: Duplex
    try {
      sock = await openProxySocket(proxy, params.proxyPassword, params.host, params.port)
    } catch (err) {
      throw new Error(`代理连接失败：${err instanceof Error ? err.message : String(err)}`)
    }
    return connectClient(cfg, sock, params.onBanner)
  }
  return connectClient(cfg, undefined, params.onBanner)
}

/** 经由已建立连接，向目标 host:port 打通一条直连隧道流（ProxyJump 跳板链用） */
export function forwardThrough(prev: Client, host: string, port: number): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    prev.forwardOut('127.0.0.1', 0, host, port, (err, stream) => {
      if (err) reject(err)
      else resolve(stream)
    })
  })
}

/** 把 ssh2 的原始错误翻译成人话 */
export function humanizeConnectError(raw: string): string {
  if (/authentication|All configured authentication methods failed/i.test(raw)) {
    return '认证失败：用户名或密码/密钥不正确'
  }
  if (/ECONNREFUSED/i.test(raw)) return '连接被拒绝：目标端口未监听 SSH 服务'
  if (/ETIMEDOUT|timeout/i.test(raw)) return '连接超时：网络不可达或端口被拦截'
  if (/ENOTFOUND|EAI_AGAIN/i.test(raw)) return '主机名无法解析'
  if (/EHOSTUNREACH|ENETUNREACH/i.test(raw)) return '主机不可达：请检查设备是否在线、网段是否连通'
  if (/no matching|Unable to negotiate/i.test(raw)) return '算法协商失败：设备 SSH 版本过旧或配置受限'
  return raw
}
