import { create } from 'zustand'
import { onSessionClosed } from '@/lib/sessionLifecycle'
import { resetSerialTimestamp, stampSerialChunk } from '@shared/serialTimestamp'
import { scanKeywordChunk } from '@shared/serialKeywordScan'

export const SERIAL_ALERT_KEYWORDS = ['Kernel panic', 'Out of memory', 'Call Trace'] as const

const tailBySession = new Map<string, string>()

export { stampSerialChunk }

interface SerialMonitorState {
  timestampById: Record<string, boolean>
  hitsById: Record<string, Record<string, number>>
  toggleTimestamp: (sessionId: string) => void
  recordData: (sessionId: string, data: string) => number
  clearHits: (sessionId: string) => void
  clearSession: (sessionId: string) => void
}

export const useSerialMonitorStore = create<SerialMonitorState>()((set, get) => ({
  timestampById: {},
  hitsById: {},

  toggleTimestamp: (sessionId) =>
    set((s) => {
      const next = { ...s.timestampById }
      if (next[sessionId]) delete next[sessionId]
      else next[sessionId] = true
      resetSerialTimestamp(sessionId)
      return { timestampById: next }
    }),

  recordData: (sessionId, data) => {
    let delta = 0
    const hits = { ...(get().hitsById[sessionId] ?? {}) }
    const scan = scanKeywordChunk(
      tailBySession.get(sessionId) ?? '',
      data,
      SERIAL_ALERT_KEYWORDS
    )
    for (const keyword of SERIAL_ALERT_KEYWORDS) {
      const count = scan.hits[keyword] ?? 0
      if (count > 0) {
        hits[keyword] = (hits[keyword] ?? 0) + count
        delta += count
      }
    }
    tailBySession.set(sessionId, scan.tail)
    if (delta > 0) set((s) => ({ hitsById: { ...s.hitsById, [sessionId]: hits } }))
    return delta
  },

  clearHits: (sessionId) =>
    set((s) => {
      const next = { ...s.hitsById }
      delete next[sessionId]
      return { hitsById: next }
    }),

  clearSession: (sessionId) => {
    resetSerialTimestamp(sessionId)
    tailBySession.delete(sessionId)
    set((s) => {
      const timestampById = { ...s.timestampById }
      const hitsById = { ...s.hitsById }
      delete timestampById[sessionId]
      delete hitsById[sessionId]
      return { timestampById, hitsById }
    })
  }
}))

onSessionClosed((sessionId) => useSerialMonitorStore.getState().clearSession(sessionId))
