import type { TransferRecord, TrzszTransferState } from '@shared/types'

/** 协议握手串，trzsz 内部常量是 '::TRZSZ:TRANSFER:' */
const HANDSHAKE = '::TRZSZ:TRANSFER:'

/** 握手整行（S=下载 sz、R/D=上传 rz），录制时要剔掉，否则回放是一屏乱码 */
const HANDSHAKE_RE = /::TRZSZ:TRANSFER:[SRD]:\d+\.\d+\.\d+(?::\d+)?\r?\n?/g

/** 进度条限流：trzsz 自己 200ms 才重绘一次，我们比它更松一点 */
export const STATE_EMIT_MS = 150

/** 远端没装 trz/tsz 时的两种证据：shell 报 command not found，或 3 秒没开始传 */
export const NOT_FOUND_RE = /command not found:?\s*(?:trz|tsz)|(?:trz|tsz)(?: -d)?: (?:command )?not found/i

/**
 * 状态形状放在 @shared/types（渲染层也要读），这里只做转出，
 * 免得主进程与渲染层各写一份字段名然后悄悄漂移。
 */
export type TrzszState = TrzszTransferState

export interface TrzszBridgeHooks {
  /**
   * 把协议帧写回远端。
   *
   * 上传的数据块是原始二进制（trzsz 的压缩 + 校验都按字节算），
   * 绝不能先 decode 成 UTF-8 字符串再 encode 回去 —— 非法字节会变成 U+FFFD，
   * 远端校验必败。类型为 string 的只有控制帧，其余原样透传。
   */
  sendToServer: (data: string | Uint8Array) => void
  /** 把要显示在终端里的文本送出去（进度条、Saved 文案都由 trzsz 自己拼好） */
  emitText: (text: string) => void
  /** 传输状态变化，给状态条与提示用 */
  emitState: (state: TrzszState) => void
  /** 下载时选目录（原生对话框） */
  pickSaveDirectory: () => Promise<string | undefined>
  /** 上传时选文件 / 目录（原生对话框） */
  pickSendFiles: (directory: boolean) => Promise<string[] | undefined>
  /**
   * 落一条传输记录。
   *
   * 身份字段（connectionId / connectionName / target）由 sessionManager 补齐后
   * 交给 transferRecord 落盘 —— 桥接层不认识会话表（反过来才是依赖方向）。
   * 记录只在开始/结束时各写一次，进度不落盘。
   */
  recordTransfer: (rec: Omit<TransferRecord, 'connectionId' | 'connectionName' | 'target'>) => void
}

/** 判断一段输出是否含 trzsz 握手 —— 只有这一步命中才值得为会话创建过滤器 */
export function looksLikeTrzsz(text: string): boolean {
  return text.includes(HANDSHAKE)
}

/**
 * 握手串长度 - 1：只要留这么长的尾巴，任何跨帧切分都能拼回来。
 * 再多留就是白占内存（每个 SSH 会话一份），再少就可能漏掉两帧之间被切开的串。
 */
const TAIL_KEEP = Math.max(HANDSHAKE.length - 1, 64)

/**
 * 跨帧握手识别：拼接上一帧尾巴与本帧文本后匹配。
 *
 * 握手串 16 字节，超过一个 MSS 时被 TCP 切成两帧是常态 ——
 * 只在单帧上匹配会永远看不到握手，于是整个会话都不建过滤器。
 */
export function looksLikeTrzszFrame(tail: string, text: string): boolean {
  if (!text && !tail) return false
  return (tail ? tail + text : text).includes(HANDSHAKE)
}

/** 握手整行的非全局副本：exec 一次就够，不共享 lastIndex */
const HANDSHAKE_MATCH_RE = new RegExp(HANDSHAKE_RE.source)

export interface TrzszReassembly {
  /** 要喂给过滤器的文本（跨帧时已把上一帧的尾巴补在前面） */
  feed: string
  /** 本帧开头已显示过的字符数（跨帧重组补回来的前缀），终端要剔掉免得双倍回显 */
  shownSkip: number
  /** 本帧开头属于握手的字符数（跨帧时的后半段），录制要剔掉 */
  recordSkip: number
  /** 命中完整握手后剩下的尾巴；undefined 表示本帧没出现完整握手，由调用方滚动保留 */
  rest?: string
}

/**
 * 跨帧握手重组。
 *
 * TrzszFilter 只在**单次传入的字符串**里找握手正则，它自己不做跨帧缓存。
 * TCP 自适应 flush 把握手切成 "::TRZSZ:TRAN" + "SFER:S:1.1.0:..." 是常态，
 * 于是过滤器永远看不到完整串 —— 传输根本起不来。
 *
 * 判据是「完整握手**严格跨越**边界」（起点在尾巴里、终点在本帧里）：
 * - 完整落在尾巴里 = 上一帧早就处理过，这帧不能再喂一遍（旧实现只判起点，
 *   于是传输结束后每敲一个字符都把旧握手重新喂进过滤器 —— 反复弹文件框）；
 * - 起点在本帧 = 没被切开，原样喂。
 * 只要命中完整握手，尾巴就截到握手之后，别让握手长期赖在 record.tail 里。
 */
export function reassembleTrzszHandshake(tail: string, text: string): TrzszReassembly {
  const plain: TrzszReassembly = { feed: text, shownSkip: 0, recordSkip: 0 }
  const joined = tail + text
  if (joined.length === 0) return plain
  const m = HANDSHAKE_MATCH_RE.exec(joined)
  if (!m) return plain
  const start = m.index
  const end = start + m[0].length
  const rest = joined.slice(end)
  // 完整落在尾巴里：解释过了，本帧原样喂，只把陈旧握手从尾巴里丢掉
  if (end <= tail.length) return { ...plain, rest }
  // 起点在本帧：没被切开
  if (start >= tail.length) return { ...plain, rest }
  // 严格跨帧：补回上一帧的前缀，同时把已显示过/已属于握手的部分记下来
  return {
    feed: joined.slice(start),
    shownSkip: tail.length - start,
    recordSkip: end - tail.length,
    rest
  }
}

/** 更新每会话保留的输出尾巴（只留恰好够跨帧匹配的长度） */
export function keepTrzszTail(prev: string, text: string): string {
  const joined = prev ? prev + text : text
  return joined.length <= TAIL_KEEP ? joined : joined.slice(-TAIL_KEEP)
}

/**
 * 从文本里剔除握手整行（只用于会话录制，终端照常显示）。
 *
 * 顺带剔掉**结尾的半截握手**：跨帧切开时前半段本身不构成整行，
 * 旧实现原样录进 .cast，回放里就是一段乱码。半截留在内存里没意义，
 * 下一帧会由 reassembleTrzszHandshake 补全。
 */
export function stripTrzszHandshake(text: string): string {
  let out = text.includes(HANDSHAKE) ? text.replace(HANDSHAKE_RE, '') : text
  // 至少 4 个字符才当半截握手：普通输出以 ":" 结尾（如 "root@host:"）时不能误删
  const limit = Math.min(out.length, HANDSHAKE.length - 1)
  for (let n = limit; n >= 4; n -= 1) {
    if (out.endsWith(HANDSHAKE.slice(0, n))) {
      out = out.slice(0, out.length - n)
      break
    }
  }
  return out
}

/**
 * 这段输出是否像「远端没装 trz / tsz」。
 *
 * 单独导出的原因：用户手动敲 `trz` 时我们还没有创建过滤器（只在看到握手才建），
 * 那条路径上没人解析输出，于是「没装」的提示永远出不来。sessionManager.flush()
 * 在无过滤器的分支上再调一次这个函数，两条路径就都能提示了。
 */
export function looksLikeTrzszMissing(text: string): boolean {
  return NOT_FOUND_RE.test(text)
}

/** writeToTerminal 的入参可能是 string / ArrayBuffer / Uint8Array / Blob，统一成 string */
export function asText(output: string | ArrayBuffer | Uint8Array | Blob): string {
  if (typeof output === 'string') return output
  if (output instanceof ArrayBuffer) return Buffer.from(output).toString('utf8')
  if (ArrayBuffer.isView(output)) return Buffer.from(output.buffer, output.byteOffset, output.byteLength).toString('utf8')
  // Blob 只在浏览器分支出现，主进程不会走到；留一条兜底不抛
  return ''
}
