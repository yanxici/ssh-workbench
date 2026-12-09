import type { SessionLogEvent } from '@shared/types'
import { tNow } from '@/i18n/core'
import { useToastStore } from '@/stores/toastStore'
import type { PlayerCursor, PlayerSetters } from './cursor'

/**
 * 旧格式（整文件 JSON 行）日志加载。
 *
 * 分批解析的挂起定时器与取消钩子：卸载/切换日志时必须真停掉剩余批次，
 * 并让返回的 Promise 以 false 落地，而不是永远挂起或「假成功」。
 * 取消钩子经 onCancelable 交还给调用方的 effect cleanup。
 */
export async function loadLegacyLog({
  path,
  cursor,
  isDisposed,
  setters,
  onCancelable
}: {
  path: string
  cursor: PlayerCursor
  isDisposed: () => boolean
  setters: Pick<PlayerSetters, 'setError' | 'setDuration' | 'setReady'>
  onCancelable: (cancel: (() => void) | null) => void
}): Promise<boolean> {
  const { setError, setDuration, setReady } = setters
  /*
   * 不走 call()：主进程对超过 64MB 的旧格式日志会抛 LEGACY_LOG_TOO_LARGE，
   * 经 call() 只会弹一条笼统的「读取失败」toast 并丢掉原因。这里自己拆 IpcResult，
   * 认出这个标记就给出可操作的提示（改用 .cast），其余错误仍按原样弹 toast。
   */
  let content: string
  try {
    const res = await window.api.logs.read(path)
    if (isDisposed()) return false
    if (!res.ok) {
      if (res.error.includes('LEGACY_LOG_TOO_LARGE')) {
        setError(tNow('panel.logPlayer.legacyTooLarge'))
      } else {
        useToastStore.getState().push({
          kind: 'error',
          title: tNow('panel.logPlayer.readError'),
          detail: res.error
        })
      }
      return false
    }
    content = res.data
  } catch (err) {
    if (isDisposed()) return false
    useToastStore.getState().push({
      kind: 'error',
      title: tNow('panel.logPlayer.readError'),
      detail: err instanceof Error ? err.message : String(err)
    })
    return false
  }
  if (!content) return false
  const lines = content.split('\n').filter((l) => l.trim())
  const generation = cursor.generation
  /*
   * 分批解析：几十万行的旧日志一次性 JSON.parse 会把主线程卡住数秒（弹窗都关不掉）。
   * 每批 5000 行后用 setTimeout(0) 让出主线程；generation/disposed 双校验保证
   * 关闭或切换日志后剩余批次立刻作废，不会把旧日志的事件写进新回放。
   * 包成 Promise：只有全部批次干净解析完才 resolve(true)，解析出错或被取消一律 false，
   * 否则调用方拿到的 true 只代表「开始解析」，出错也会被当成成功。
   */
  const CHUNK = 5000
  let legacyTimer: ReturnType<typeof setTimeout> | undefined
  return new Promise<boolean>((resolve) => {
    const events: SessionLogEvent[] = []
    let maxT = 0
    let i = 0
    let settled = false
    const stale = (): boolean => isDisposed() || cursor.generation !== generation
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      legacyTimer = undefined
      onCancelable(null)
      resolve(ok)
    }
    onCancelable(() => {
      if (legacyTimer !== undefined) clearTimeout(legacyTimer)
      finish(false)
    })
    const parseChunk = (): void => {
      legacyTimer = undefined
      if (stale()) {
        finish(false)
        return
      }
      const end = Math.min(i + CHUNK, lines.length)
      try {
        for (; i < end; i += 1) {
          if (i === 0) continue
          const row = JSON.parse(lines[i]) as unknown
          if (Array.isArray(row) && typeof row[0] === 'number' && typeof row[2] === 'string') {
            events.push({
              index: events.length,
              t: row[0],
              kind: row[1] === 'i' ? 'i' : 'o',
              data: row[2]
            })
            maxT = Math.max(maxT, row[0])
          }
        }
      } catch {
        if (!stale()) setError(tNow('panel.logPlayer.parseError'))
        finish(false)
        return
      }
      if (i >= lines.length) {
        if (stale()) {
          finish(false)
          return
        }
        cursor.events = events
        cursor.duration = Math.max(maxT, 0.1)
        setDuration(Math.max(maxT, 0.1))
        setReady(true)
        finish(true)
      } else {
        legacyTimer = setTimeout(parseChunk, 0)
      }
    }
    parseChunk()
  })
}
