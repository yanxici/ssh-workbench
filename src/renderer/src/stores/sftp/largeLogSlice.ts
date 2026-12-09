import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { LARGE_LOG_BUFFER_MAX, LARGE_LOG_WINDOW } from './constants'
import type { SftpState } from './types'

let largeLogTailBusy = false
let largeLogRev = 0

/*
 * 向前拼接：窗口边界可能切在行中间，新块的最后一段与旧首行属于同一行。
 * 只拷贝行指针数组，不再拼出并 slice 数 MB 的连续字符串。
 */
function prependLines(head: string[], tail: string[]): string[] {
  if (tail.length === 0) return head
  const out = head.slice(0, -1)
  out.push((head[head.length - 1] ?? '') + tail[0])
  for (let k = 1; k < tail.length; k += 1) out.push(tail[k])
  return out
}

/** 超过 32MB 的只读大日志窗口：打开 / 翻页 / 追尾 */
export type SftpLargeLogSlice = Pick<
  SftpState,
  'openLargeLog' | 'loadLargeLog' | 'appendLargeLogTail' | 'setLargeLogFollowing' | 'closeLargeLog'
>

export const createSftpLargeLogSlice: StateCreator<SftpState, [], [], SftpLargeLogSlice> = (
  set,
  get
) => ({
  openLargeLog: async (sessionId, path, seq) => {
    const st = await call(window.api.sftp.stat(sessionId, path), {
      errorTitle: tNow('files.ui.largeLog.openFailed')
    })
    if (!st) return
    // 被更晚的一次打开接管：丢弃本次，避免大文件晚归覆盖刚打开的小文件编辑器
    if (seq !== undefined && get().openEditorSeq !== seq) return
    const offset = Math.max(0, st.size - LARGE_LOG_WINDOW)
    const range = await call(
      window.api.sftp.readRange(sessionId, path, offset, LARGE_LOG_WINDOW),
      { errorTitle: tNow('files.ui.largeLog.openFailed') }
    )
    if (!range) return
    if (seq !== undefined && get().openEditorSeq !== seq) return
    set({
      largeLog: {
        sessionId,
        path,
        lines: range.content.split('\n'),
        chars: range.content.length,
        encoding: range.encoding,
        offset: range.offset,
        end: range.size,
        size: range.size,
        mtime: range.mtime,
        loading: false,
        following: false,
        rev: ++largeLogRev,
        lastOp: 'open',
        added: 0
      },
      open: false
    })
  },

  loadLargeLog: async (mode) => {
    const current = get().largeLog
    if (!current || current.loading) return
    const offset =
      mode === 'head'
        ? 0
        : mode === 'tail'
          ? Math.max(0, current.size - LARGE_LOG_WINDOW)
          : Math.max(0, current.offset - LARGE_LOG_WINDOW)
    if (mode === 'up' && current.offset === 0) return
    const length =
      mode === 'up'
        ? Math.min(LARGE_LOG_WINDOW, current.offset)
        : LARGE_LOG_WINDOW
    set({ largeLog: { ...current, loading: true } })
    const range = await call(
      window.api.sftp.readRange(current.sessionId, current.path, offset, length),
      { errorTitle: tNow('files.ui.largeLog.loadFailed') }
    )
    if (!range) {
      set((s) =>
        s.largeLog && s.largeLog.path === current.path && s.largeLog.sessionId === current.sessionId
          ? { largeLog: { ...s.largeLog, loading: false } }
          : s
      )
      return
    }
    set((s) => {
      const cur = s.largeLog
      if (!cur || cur.sessionId !== current.sessionId || cur.path !== current.path) return s
      const incoming = range.content.split('\n')
      if (mode === 'up') {
        const merged = prependLines(incoming, cur.lines)
        let chars = range.content.length + cur.chars
        let end = cur.end
        let n = merged.length
        // 超上限从尾部丢行：读者正在往上翻，尾部离视口最远
        while (chars > LARGE_LOG_BUFFER_MAX && n > 1) {
          n -= 1
          chars -= merged[n].length + 1
          end = -1
        }
        if (n < merged.length) merged.length = n
        return {
          largeLog: {
            ...cur,
            lines: merged,
            chars,
            end,
            offset: range.offset,
            size: range.size,
            mtime: range.mtime,
            loading: false,
            rev: ++largeLogRev,
            lastOp: 'up',
            added: Math.max(0, incoming.length - 1)
          }
        }
      }
      return {
        largeLog: {
          ...cur,
          lines: incoming,
          chars: range.content.length,
          end: Math.min(range.size, offset + length),
          offset: range.offset,
          size: range.size,
          mtime: range.mtime,
          loading: false,
          rev: ++largeLogRev,
          lastOp: mode,
          added: 0
        }
      }
    })
  },

  appendLargeLogTail: async () => {
    const current = get().largeLog
    if (!current || current.loading || largeLogTailBusy) return
    largeLogTailBusy = true
    try {
      const st = await call(window.api.sftp.stat(current.sessionId, current.path), {
        silent: true
      })
      if (!st || (st.size === current.size && st.mtime === current.mtime)) return
      /*
       * 增量追尾：窗口已贴着 EOF 且文件只是变长时，只读新增字节并接到尾行上，
       * 不再每 1.5s 重读 1MB 再整体替换。截断/改写/增量过大/逼近上限时退回整窗重读。
       */
      const grow = st.size - current.size
      const incremental =
        current.end === current.size &&
        grow > 0 &&
        grow <= LARGE_LOG_WINDOW &&
        current.chars + grow <= LARGE_LOG_BUFFER_MAX
      const start = incremental ? current.size : Math.max(0, st.size - LARGE_LOG_WINDOW)
      const length = incremental ? grow : LARGE_LOG_WINDOW
      const range = await call(
        window.api.sftp.readRange(current.sessionId, current.path, start, length),
        { silent: true }
      )
      if (!range) return
      set((s) => {
        const cur = s.largeLog
        // 期间用户跳了头部/向上加载：rev 变了，这次追尾结果作废
        if (
          !cur ||
          cur.sessionId !== current.sessionId ||
          cur.path !== current.path ||
          cur.rev !== current.rev ||
          cur.loading
        ) {
          return s
        }
        const end = Math.min(range.size, start + length)
        if (incremental) {
          if (!range.content) return { largeLog: { ...cur, size: range.size, mtime: range.mtime } }
          return {
            largeLog: {
              ...cur,
              lines: prependLines(cur.lines, range.content.split('\n')),
              chars: cur.chars + range.content.length,
              end,
              size: range.size,
              mtime: range.mtime,
              rev: ++largeLogRev,
              lastOp: 'append',
              added: 0
            }
          }
        }
        return {
          largeLog: {
            ...cur,
            lines: range.content.split('\n'),
            chars: range.content.length,
            offset: range.offset,
            end,
            size: range.size,
            mtime: range.mtime,
            rev: ++largeLogRev,
            lastOp: 'append',
            added: 0
          }
        }
      })
    } finally {
      largeLogTailBusy = false
    }
  },

  setLargeLogFollowing: (following) =>
    set((s) => (s.largeLog ? { largeLog: { ...s.largeLog, following } } : s)),

  closeLargeLog: () => set({ largeLog: null })
})
