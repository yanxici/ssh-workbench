/**
 * 分屏同步输入与后台标签未读的纯判定函数。
 *
 * 刻意不 import 任何 store：TabBar / sessionStore 都不能反向依赖 splitStore
 * （paneRegistry.ts 的注释里记过这个循环依赖），这里只吃 { type } 形状的数据，
 * 由调用方把状态查好传进来。纯函数才好让 scripts/verify-split-sync.cjs 直接跑。
 */
import type { ConnStatus } from '@shared/types'
import type { PaneNode } from '@/lib/paneTree'

/** 默认的「离开多久才算真的走了」阈值：切标签途中的抖动不该点亮未读 */
const DEFAULT_UNREAD_GRACE_MS = 500

/**
 * 同步输入的广播目标。
 *
 * 三条硬约束（少一条就会把字节打进用户没盯着的终端）：
 *  1. 只在当前标签自己的窗格树里取叶子，绝不跨标签；
 *  2. 只广播给 connected 的窗格，断线/连接中的窗格丢掉输入是静默的；
 *  3. 自己永远排在里面（哪怕自己正断线重连），否则这一格敲的字会丢。
 *
 * 单窗格（或没有树）时返回 [selfId]，调用方据此走原来的 session.write 单播。
 */
export function resolveSyncTargets(
  tabRoot: PaneNode | undefined,
  syncEnabled: boolean,
  sessions: Array<{ id: string; status: ConnStatus }>,
  selfId: string
): string[] {
  if (!tabRoot || !syncEnabled) return [selfId]

  const ids = collectLeafIds(tabRoot)
  if (ids.length < 2) return [selfId]
  if (!ids.includes(selfId)) return [selfId]

  const statusById = new Map(sessions.map((s) => [s.id, s.status]))
  return ids.filter((id) => id === selfId || statusById.get(id) === 'connected')
}

/** 与 paneTree.leafIds 同序（左→右、上→下），但不 import 它，避免把整棵树的实现拖进来 */
function collectLeafIds(node: PaneNode): string[] {
  if (node.type === 'leaf') return [node.sessionId]
  return [...collectLeafIds(node.children[0]), ...collectLeafIds(node.children[1])]
}

export interface UnreadInput {
  /** 该会话所在标签是否就是当前激活标签（且这一格可见） */
  isVisibleInActiveTab: boolean
  status: ConnStatus
  /** 本次到达的终端数据（原样，含 ANSI 控制序列） */
  data: string
  /** 离开该标签的时刻；从未离开过则为 undefined */
  leftAt?: number
  now: number
  graceMs?: number
}

/**
 * 后台标签要不要点亮未读圆点。
 *
 * 误报比漏报更伤：一个总亮着的圆点等于没有圆点，用户会彻底忽略它。
 * 所以纯控制序列（清屏、改色、光标移动、OSC 改标题）与纯空白一律不算输出，
 * 且必须有超过 graceMs 的离开时长。
 */
export function shouldMarkUnread(input: UnreadInput): boolean {
  if (input.isVisibleInActiveTab) return false
  if (input.status !== 'connected') return false

  const grace = input.graceMs ?? DEFAULT_UNREAD_GRACE_MS
  if (input.leftAt !== undefined && input.now - input.leftAt < grace) return false

  return hasVisibleText(input.data)
}

/*
 * 单遍扫描：跳过 CSI / OSC / DCS / PM / APC / 两三字节 ESC 序列，遇到第一个可见字符立即返回。
 * 为什么不用正则链：后台标签每帧都要过一次，原来 5 次 replace 每次都复制整段字符串，
 * TUI 全屏重绘时几十 KB 的帧会被白白拷贝 5 遍；这里零分配，且多数输出在前几个字符就命中。
 * 未收尾的序列（ESC [ 到串尾、孤立的尾部 ESC）视为控制符：分片切在序列中间很常见，
 * 把半截参数当成可见文本会造成误报。
 */
function hasVisibleText(data: string): boolean {
  const n = data.length
  let i = 0
  while (i < n) {
    const c = data.charCodeAt(i)
    if (c !== 0x1b) {
      if (c > 0x20 && c !== 0x7f && !isUnicodeSpace(c)) return true
      i++
      continue
    }
    if (i + 1 >= n) return false
    const k = data.charCodeAt(i + 1)
    if (k === 0x5b) {
      // CSI：参数/中间字节直到 0x40..0x7e 终止字节
      i += 2
      while (i < n) {
        const t = data.charCodeAt(i++)
        if (t >= 0x40 && t <= 0x7e) break
      }
      continue
    }
    if (k === 0x5d || k === 0x50 || k === 0x5e || k === 0x5f) {
      // OSC / DCS / PM / APC：BEL 或 ST(ESC \) 收尾
      i += 2
      while (i < n) {
        const t = data.charCodeAt(i)
        if (t === 0x07) {
          i++
          break
        }
        if (t === 0x1b && i + 1 < n && data.charCodeAt(i + 1) === 0x5c) {
          i += 2
          break
        }
        i++
      }
      continue
    }
    // ESC + 中间字节 + 末字节，例如 ESC ( B 字符集指定
    if (k >= 0x20 && k <= 0x2f) {
      i += 3
      continue
    }
    // 两字节转义：ESC 7 / ESC M / ESC = 等
    if (k >= 0x30 && k <= 0x7e) {
      i += 2
      continue
    }
    // 非法转义：只丢掉 ESC，后面的字符照常判定（与旧正则剥掉控制符后的语义一致）
    i++
  }
  return false
}

/*
 * 旧实现用 \s 剥空白，包含 NBSP / 全角空格 / BOM 等。只在 >= 0x80 时才查，
 * ASCII 快路径不受影响，同时不放宽「纯空白不点亮」的语义。
 */
function isUnicodeSpace(c: number): boolean {
  if (c < 0x80) return false
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  )
}
