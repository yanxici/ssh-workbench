import type { SessionLogEvent } from '@shared/types'

/** 索引模式下每页事件数：8x 播放时约够 2-5 秒，预取阈值再提前一页 */
export const PAGE_EVENTS = 800
export const PREFETCH_AHEAD = 250
export const KEEP_BEHIND = 2400

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/**
 * 回放游标：原先散落的十几个 useRef 收拢成一个可变对象，
 * 这样加载器 / 播放循环拆到独立模块后只需传一个引用，生命周期与语义不变。
 */
export interface PlayerCursor {
  events: SessionLogEvent[]
  /** indexed 模式：已加载事件按绝对序号存放，播放时按需淘汰旧块 */
  eventMap: Map<number, SessionLogEvent>
  handleId: string | null
  nextIndex: number
  total: number
  endReached: boolean
  fetching: boolean
  /** 读页重开一次仍失败后置位：停止 rAF 重试，避免每帧打失效 IPC。 */
  failed: boolean
  fetchMore: () => Promise<void>
  generation: number
  idx: number
  currentEvt: number
  duration: number
  speed: number
}

export function createCursor(): PlayerCursor {
  return {
    events: [],
    eventMap: new Map<number, SessionLogEvent>(),
    handleId: null,
    nextIndex: 0,
    total: 0,
    endReached: false,
    fetching: false,
    failed: false,
    fetchMore: async () => {},
    generation: 0,
    idx: 0,
    currentEvt: 0,
    duration: 0.1,
    speed: 2
  }
}

/** 已加载事件总数：索引模式看主进程报告的总数，旧格式看内存数组 */
export function totalEvents(c: PlayerCursor): number {
  return c.handleId ? c.total : c.events.length
}

/** 加载器回写 React 状态用的回调集合 */
export interface PlayerSetters {
  setReady: (v: boolean) => void
  setError: (v: string | null) => void
  setDuration: (v: number) => void
  setPlaying: (v: boolean) => void
}
