import { tNow } from '@/i18n/core'
import { call } from '@/lib/ipc'
import { KEEP_BEHIND, PAGE_EVENTS, type PlayerCursor, type PlayerSetters } from './cursor'
import { loadLegacyLog } from './legacyLoader'

interface LoadOptions {
  path: string
  cursor: PlayerCursor
  isDisposed: () => boolean
  setters: PlayerSetters
  onCancelable: (cancel: (() => void) | null) => void
}

/** 索引模式按页拉取：装到 cursor.fetchMore 上，由播放循环按需触发 */
function createFetchMore({ path, cursor, isDisposed, setters }: LoadOptions): () => Promise<void> {
  const { setError, setDuration, setPlaying } = setters
  return async () => {
    const handleId = cursor.handleId
    if (!handleId || cursor.fetching || cursor.failed || cursor.endReached) return
    const generation = cursor.generation
    cursor.fetching = true
    try {
      const readPage = (id: string) =>
        call(
          window.api.logs.readIndex({
            handleId: id,
            start: cursor.nextIndex,
            limit: PAGE_EVENTS
          }),
          { silent: true }
        )
      const failRead = (): void => {
        cursor.failed = true
        setError(tNow('panel.logPlayer.readError'))
        setPlaying(false)
      }

      let chunk = await readPage(handleId)
      if (!chunk) {
        // 句柄可能因空闲回收/并发淘汰失效：用原路径重开一次再重试当前页。
        const reopened = await call(window.api.logs.openIndex(path), { silent: true })
        if (!reopened) {
          failRead()
          return
        }
        if (isDisposed() || generation !== cursor.generation) {
          void call(window.api.logs.closeIndex(reopened.handleId), { silent: true })
          return
        }
        void call(window.api.logs.closeIndex(handleId), { silent: true })
        cursor.handleId = reopened.handleId
        cursor.total = reopened.meta.events
        cursor.duration = Math.max(reopened.meta.duration, 0.1)
        setDuration(Math.max(reopened.meta.duration, 0.1))
        chunk = await readPage(reopened.handleId)
      }
      if (!chunk) {
        failRead()
        return
      }
      if (isDisposed() || generation !== cursor.generation) {
        return
      }
      for (const event of chunk.events) cursor.eventMap.set(event.index, event)
      cursor.nextIndex = chunk.nextIndex
      cursor.total = chunk.total
      cursor.endReached = chunk.done
      const keepFrom = cursor.idx - KEEP_BEHIND
      for (const key of cursor.eventMap.keys()) {
        if (key < keepFrom) cursor.eventMap.delete(key)
      }
    } finally {
      if (generation === cursor.generation) cursor.fetching = false
    }
  }
}

/**
 * 加载入口：先问主进程走哪种回放模式，旧格式整读分批解析，
 * 索引模式打开句柄后预取首页。任何异常统一落成「解析失败」提示。
 */
export async function startLogLoad(opts: LoadOptions): Promise<void> {
  const { path, cursor, isDisposed, setters } = opts
  try {
    const mode = await call(window.api.logs.replayMode(), { silent: true })
    if (isDisposed()) return
    if (mode === 'legacy') {
      await loadLegacyLog(opts)
      return
    }

    const session = await call(window.api.logs.openIndex(path), {
      errorTitle: tNow('panel.logPlayer.readError')
    })
    if (session && isDisposed()) {
      void call(window.api.logs.closeIndex(session.handleId), { silent: true })
      return
    }
    if (!session) return
    cursor.handleId = session.handleId
    cursor.total = session.meta.events
    cursor.nextIndex = 0
    cursor.endReached = session.meta.events === 0
    cursor.duration = Math.max(session.meta.duration, 0.1)
    setters.setDuration(Math.max(session.meta.duration, 0.1))

    cursor.fetchMore = createFetchMore(opts)

    if (!cursor.endReached) await cursor.fetchMore()
    if (isDisposed()) return
    setters.setReady(true)
  } catch {
    if (isDisposed()) return
    setters.setError(tNow('panel.logPlayer.parseError'))
  }
}
