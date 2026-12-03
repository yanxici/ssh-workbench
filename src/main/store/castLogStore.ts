import { randomUUID } from 'node:crypto'
import { openCastIndex, type CastChunk, type CastIndexHandle, type CastMeta } from '../native/castIndex'
import { resolveSessionLogPath } from './sessionLogs'

/**
 * 回放索引句柄管理。
 *
 * 渲染层只拿 handleId；路径白名单、打开数量与空闲回收都在主进程。
 * 为什么要上限和超时：弹框异常卸载、渲染进程刷新、用户连续点开十几个日志，
 * 都可能留下没人 close 的句柄。上限内做 LRU 淘汰，空闲 10 分钟自动关，
 * 保证不会把文件句柄和 Rust 索引堆内存攒到进程退出。
 */

const MAX_OPEN_HANDLES = 4

function idleTimeoutMs(): number {
  const raw = Number(process.env.PORTIX_LOG_INDEX_IDLE_MS)
  // 用户暂停回放时可能长时间不动；60 秒会在回来点播放时触发无效句柄。
  return Number.isFinite(raw) && raw >= 0 ? raw : 10 * 60_000
}

export interface CastLogSession {
  handleId: string
  meta: CastMeta
}

export interface CastReadRequest {
  handleId: string
  /** 事件序号分页：从 start 开始取 limit 条 */
  start?: number
  /** 时间窗分页：从 from 秒开始取 limit 条 */
  from?: number
  limit: number
}

interface Entry {
  id: string
  path: string
  handle: CastIndexHandle
  lastUsed: number
  timer?: NodeJS.Timeout
}

const entries = new Map<string, Entry>()
let closeGen = 0

function touch(entry: Entry): void {
  entry.lastUsed = Date.now()
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = setTimeout(() => {
    closeCastLog(entry.id)
  }, idleTimeoutMs())
  entry.timer.unref?.()
}

function closeEntry(entry: Entry): void {
  if (entry.timer) clearTimeout(entry.timer)
  try {
    entry.handle.close()
  } catch {
    /* 已释放 */
  }
}

export async function openCastLog(filePath: string): Promise<CastLogSession> {
  // 白名单校验必须在打开任何文件之前：这里直接交给 Rust/JS 索引器读盘。
  const safePath = resolveSessionLogPath(filePath)
  const generation = closeGen
  const handle = await openCastIndex(safePath)
  // closeAll 可能发生在 await 期间（窗口关闭/刷新）；此时刚打开的句柄不能再入表。
  if (generation !== closeGen) {
    try {
      handle.close()
    } catch {
      /* 已释放 */
    }
    throw new Error('日志回放会话已关闭')
  }
  // 淘汰必须放在 await 之后：并发 open 同时通过限额检查会突破上限。
  while (entries.size >= MAX_OPEN_HANDLES) {
    let oldest: Entry | null = null
    for (const entry of entries.values()) {
      if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry
    }
    if (!oldest) break
    closeCastLog(oldest.id)
  }
  const id = randomUUID()
  const entry: Entry = {
    id,
    path: safePath,
    handle,
    lastUsed: Date.now()
  }
  entries.set(id, entry)
  touch(entry)
  return { handleId: id, meta: handle.meta() }
}

export async function readCastLog(request: CastReadRequest): Promise<CastChunk> {
  const entry = entries.get(request.handleId)
  if (!entry) throw new Error('日志回放会话已关闭')
  touch(entry)
  const limit = Math.max(1, Math.floor(request.limit))
  if (typeof request.from === 'number' && Number.isFinite(request.from)) {
    return entry.handle.readWindow(request.from, limit)
  }
  const start = Number.isFinite(request.start) ? Math.max(0, Math.floor(request.start as number)) : 0
  return entry.handle.readRange(start, limit)
}

export function closeCastLog(handleId: string): void {
  const entry = entries.get(handleId)
  if (!entry) return
  entries.delete(handleId)
  closeEntry(entry)
}

export function closeAllCastLogs(): void {
  closeGen += 1
  for (const entry of entries.values()) {
    closeEntry(entry)
  }
  entries.clear()
}

/** 验证脚本用：确认句柄没有泄漏。 */
export function openCastLogCount(): number {
  return entries.size
}

export function castLogPath(handleId: string): string | null {
  return entries.get(handleId)?.path ?? null
}
