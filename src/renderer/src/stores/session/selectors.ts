import { useMemo } from 'react'
import type { ConnKind } from '@shared/types'
import { useSessionStore } from './store'
import type { SessionUi } from './types'

/** 取当前活动会话（非 hook，供事件处理使用） */
export function activeSession(): SessionUi | null {
  const s = useSessionStore.getState()
  return s.sessions.find((x) => x.id === s.activeId) ?? null
}

/**
 * 按 id 取会话的 hook。
 *
 * 为什么不用 useSessionStore((s) => s.sessions.find(...))：
 * 那个 selector 会在**任意会话**变化时重新执行 find —— 包括每 5 秒一次的
 * 延迟探测、任意终端的输出。StatusBar / SideNav / TabBar 是常驻组件，
 * 多标签时每次都要线性扫一遍；TabBar 里每个标签还各扫一次，是 O(n²)。
 *
 * 这里只订阅「这个 id 对应的会话对象」，其余会话变化不会触发重渲染。
 * 返回的也是原引用（不是新对象），符合 zustand 的相等性判断。
 */
export function useSessionById(id: string | null): SessionUi | null {
  return useSessionStore((s) => (id ? (s.sessions.find((x) => x.id === id) ?? null) : null))
}

/**
 * 为 SSH 专属面板（诊断/监控/备份/固件/隧道）挑选在线会话。
 *
 * 串口会话也是 connected，但上面没有 shell：面板拿它去跑 ps/git/rsync
 * 只会得到一串报错，还会把错误日志刷满。本地终端同理（没有 ssh2 Client），
 * 所以按 isSshSession 正向筛选，而不是只排除串口。
 */
export function pickSshSession(): SessionUi | null {
  const { sessions, activeId } = useSessionStore.getState()
  const online = sessions.filter((s) => s.status === 'connected' && isSshSession(s))
  return online.find((s) => s.id === activeId) ?? online[0] ?? null
}

/** 会话 id -> 会话对象的索引，供需要遍历多个会话的场景（如侧栏状态点） */
export function useSessionIndex(): Map<string, SessionUi> {
  const sessions = useSessionStore((s) => s.sessions)
  return useMemo(() => new Map(sessions.map((x) => [x.id, x])), [sessions])
}

/*
 * 同步按 id 取会话，给「事件回调」用 —— 那里不能调 hook。
 *
 * 为什么不直接 getState().sessions.find(...)：App.tsx 的终端数据回调每收到一帧
 * 都会取两次会话对象（一次判未读状态、一次判是否串口），而 sessions 是数组，
 * 每帧两次 O(n) 扫描。终端狂刷输出时这段在每个帧上都要跑一遍，多标签时是
 * 可观察到的主线程开销。
 *
 * 索引按「sessions 数组引用」缓存：store 每次改都是换新数组（map 出新的），
 * 所以引用没变就等于内容没变，不必重建 Map。
 */
let indexSource: SessionUi[] | null = null
let indexMap = new Map<string, SessionUi>()

export function getSessionById(id: string): SessionUi | null {
  const sessions = useSessionStore.getState().sessions
  if (sessions !== indexSource) {
    indexSource = sessions
    indexMap = new Map(sessions.map((x) => [x.id, x]))
  }
  return indexMap.get(id) ?? null
}

/**
 * 会话是否为 SSH 类型。
 *
 * 缺省 kind 按 'ssh'（V1.x 会话没有这个字段）。以前写的是「不是串口」，
 * 本地终端接进来后那种写法会把本地 PTY 也算成 SSH，指标/诊断面板就会
 * 拿它去跑远端命令 —— 所以改成正向白名单。
 */
export function isSshSession(s: Pick<SessionUi, 'kind'>): boolean {
  return (s.kind ?? 'ssh') === 'ssh'
}

/** 会话是否为本地终端（本机 PTY，没有 SFTP / 远端 shell） */
export function isLocalSession(s: Pick<SessionUi, 'kind'>): boolean {
  return s.kind === 'local'
}

/** 是否有远端 shell 可跑命令（文件树、指标、诊断等依赖它）；目前只有 SSH */
export function hasRemoteShell(s: Pick<SessionUi, 'kind'>): boolean {
  return isSshSession(s)
}

/** 能否「再开一个终端」：SSH 复用连接开新 shell，本地再起一个 PTY；串口独占不行 */
export function canMultiShell(s: Pick<SessionUi, 'kind'>): boolean {
  return isSshSession(s) || isLocalSession(s)
}

/**
 * 只取 SSH 会话。
 *
 * 为什么要有这个 selector：指标、诊断、固件、配置备份、批量执行这些功能
 * 全都建立在「对远端跑一条命令」上（主进程侧统一走 sessionManager.getClient
 * 拿 ssh2 Client 再 execCollect）。串口没有 client，让它出现在这些面板的
 * 设备下拉里，用户选了只会拿到一句「该功能仅支持 SSH 会话」—— 那不如根本
 * 不列出来。串口在 V2.0.0 的定位就是 Console 救急，不是万能终端。
 *
 * 注意这里按「是否串口」判，不是按「是否 connected」判：状态过滤各面板自己
 * 已经在做了，混在一起会让两处规则互相盖住。
 */
export function useSshSessions(): SessionUi[] {
  const sessions = useSessionStore((s) => s.sessions)
  return useMemo(() => sessions.filter(isSshSession), [sessions])
}

/**
 * 当前活动会话的连接类型（用于命令面板的「适用环境」过滤）。
 *
 * 返回 undefined 表示没有活动会话 —— 此时命令面板不做环境过滤，
 * 让人在没连接的时候也能翻看全部命令，而不是打开面板看到一片空白。
 * 只订阅 kind 一个字段，切换标签以外的状态变化（延迟探测、输出）不会触发重渲染。
 */
export function useActiveEnv(): ConnKind | undefined {
  return useSessionStore((s) => {
    const active = s.sessions.find((x) => x.id === s.activeId)
    return active?.kind
  })
}
