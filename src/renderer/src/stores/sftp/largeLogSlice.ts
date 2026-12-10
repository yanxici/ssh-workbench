import type { StateCreator } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { fileTabKey, LARGE_LOG_BUFFER_MAX, LARGE_LOG_WINDOW } from './constants'
import type { SftpState } from './types'

let largeLogTailBusy = false
let largeLogRev = 0

function prependLines(head: string[], tail: string[]): string[] {
  if (tail.length === 0) return head
  const out = head.slice(0, -1)
  out.push((head[head.length - 1] ?? '') + tail[0])
  for (let k = 1; k < tail.length; k += 1) out.push(tail[k])
  return out
}

/** 超过 32MB 的只读大日志窗口：打开 / 翻页 / 追尾 / 多标签管理 */
export type SftpLargeLogSlice = Pick<
  SftpState,
  | 'openLargeLog'
  | 'loadLargeLog'
  | 'appendLargeLogTail'
  | 'setLargeLogFollowing'
  | 'closeLargeLog'
  | 'activateLogTab'
  | 'closeLogTab'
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
    if (seq !== undefined && get().openEditorSeq !== seq) return
    const offset = Math.max(0, st.size - LARGE_LOG_WINDOW)
    const range = await call(
      window.api.sftp.readRange(sessionId, path, offset, LARGE_LOG_WINDOW),
      { errorTitle: tNow('files.ui.largeLog.openFailed') }
    )
    if (!range) return
    if (seq !== undefined && get().openEditorSeq !== seq) return
    const key = fileTabKey(sessionId, path)
    const name = path.slice(path.lastIndexOf('/') + 1) || path
    const newLog = {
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
      lastOp: 'open' as const,
      added: 0
    }
    set((s) => ({
      logsByKey: { ...s.logsByKey, [key]: newLog },
      logTabs: s.logTabs.some((t) => t.key === key)
        ? s.logTabs
        : [...s.logTabs, { key, sessionId, path, name }],
      activeLogKey: key,
      activeEditorKey: null,
      largeLog: newLog,
      editorTabActive: false,
      open: false
    }))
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
      const key = fileTabKey(current.sessionId, current.path)
      if (mode === 'up') {
        const merged = prependLines(incoming, cur.lines)
        let chars = range.content.length + cur.chars
        let end = cur.end
        let n = merged.length
        while (chars > LARGE_LOG_BUFFER_MAX && n > 1) {
          n -= 1
          chars -= merged[n].length + 1
          end = -1
        }
        if (n < merged.length) merged.length = n
        const updated = {
          ...cur,
          lines: merged,
          chars,
          end,
          offset: range.offset,
          size: range.size,
          mtime: range.mtime,
          loading: false,
          rev: ++largeLogRev,
          lastOp: 'up' as const,
          added: Math.max(0, incoming.length - 1)
        }
        return {
          largeLog: updated,
          logsByKey: { ...s.logsByKey, [key]: updated }
        }
      }
      const updated = {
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
      return {
        largeLog: updated,
        logsByKey: { ...s.logsByKey, [key]: updated }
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
        const key = fileTabKey(current.sessionId, current.path)
        if (incremental) {
          if (!range.content) {
            const updated = { ...cur, size: range.size, mtime: range.mtime }
            return { largeLog: updated, logsByKey: { ...s.logsByKey, [key]: updated } }
          }
          const updated = {
            ...cur,
            lines: prependLines(cur.lines, range.content.split('\n')),
            chars: cur.chars + range.content.length,
            end,
            size: range.size,
            mtime: range.mtime,
            rev: ++largeLogRev,
            lastOp: 'append' as const,
            added: 0
          }
          return { largeLog: updated, logsByKey: { ...s.logsByKey, [key]: updated } }
        }
        const updated = {
          ...cur,
          lines: range.content.split('\n'),
          chars: range.content.length,
          offset: range.offset,
          end,
          size: range.size,
          mtime: range.mtime,
          rev: ++largeLogRev,
          lastOp: 'append' as const,
          added: 0
        }
        return { largeLog: updated, logsByKey: { ...s.logsByKey, [key]: updated } }
      })
    } finally {
      largeLogTailBusy = false
    }
  },

  setLargeLogFollowing: (following) =>
    set((s) => {
      if (!s.largeLog || !s.activeLogKey) return s
      const updated = { ...s.largeLog, following }
      const key = s.activeLogKey
      return {
        largeLog: updated,
        logsByKey: { ...s.logsByKey, [key]: updated }
      }
    }),

  closeLargeLog: () => set({ largeLog: null, activeLogKey: null, editorTabActive: false }),

  activateLogTab: (key) => {
    const log = get().logsByKey[key]
    if (!log) return
    set({
      largeLog: log,
      activeLogKey: key,
      activeEditorKey: null,
      editorTabActive: false,
      open: false
    })
  },

  closeLogTab: (key) => {
    set((s) => {
      const nextByKey = { ...s.logsByKey }
      delete nextByKey[key]
      const nextTabs = s.logTabs.filter((t) => t.key !== key)
      const wasActive = s.activeLogKey === key
      let nextActiveKey = s.activeLogKey
      let nextLargeLog = s.largeLog
      if (wasActive) {
        const idx = s.logTabs.findIndex((t) => t.key === key)
        const fallbackIdx = idx > 0 ? idx - 1 : nextTabs.length > 0 ? 0 : -1
        if (fallbackIdx >= 0 && fallbackIdx < nextTabs.length) {
          const fallback = nextTabs[fallbackIdx]
          const fallbackLog = nextByKey[fallback.key]
          if (fallbackLog) {
            nextActiveKey = fallback.key
            nextLargeLog = fallbackLog
          } else {
            nextActiveKey = null
            nextLargeLog = null
          }
        } else {
          nextActiveKey = null
          nextLargeLog = null
        }
      }
      return {
        logsByKey: nextByKey,
        logTabs: nextTabs,
        activeLogKey: nextActiveKey,
        largeLog: nextLargeLog,
        editorTabActive: nextActiveKey !== null
      }
    })
  }
})
