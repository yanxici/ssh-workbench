import { create } from 'zustand'
import { uid } from '@/lib/utils'

export type ToastKind = 'info' | 'success' | 'warning' | 'error'

export interface Toast {
  id: string
  kind: ToastKind
  title: string
  detail?: string
  leaving?: boolean
}

interface ToastState {
  toasts: Toast[]
  push: (t: Omit<Toast, 'id'>) => void
  dismiss: (id: string) => void
  pauseDismiss: (id: string) => void
  resumeDismiss: (id: string) => void
}

const TOAST_EXIT_MS = 140

const AUTO_DISMISS: Record<ToastKind, number> = {
  info: 4000,
  success: 3000,
  warning: 6000,
  error: 8000
}

interface TimerEntry {
  timeout: ReturnType<typeof setTimeout>
  remaining: number
  startedAt: number
  paused: boolean
}

const timers = new Map<string, TimerEntry>()

function clearTimer(id: string): void {
  const entry = timers.get(id)
  if (entry) clearTimeout(entry.timeout)
  timers.delete(id)
}

function armTimer(id: string, delayMs: number, dismiss: (id: string) => void): void {
  clearTimer(id)
  const timeout = setTimeout(() => {
    timers.delete(id)
    dismiss(id)
  }, Math.max(0, delayMs))
  timers.set(id, {
    timeout,
    remaining: Math.max(0, delayMs),
    startedAt: Date.now(),
    paused: false
  })
}

export const useToastStore = create<ToastState>((set, get) => ({
  toasts: [],

  push: (t) => {
    const id = uid()
    const toast: Toast = { ...t, id }
    set((s) => ({ toasts: [...s.toasts, toast] }))
    armTimer(id, AUTO_DISMISS[t.kind], get().dismiss)
  },

  dismiss: (id) => {
    const cur = get().toasts.find((t) => t.id === id)
    if (!cur || cur.leaving) return
    clearTimer(id)
    if (
      typeof document !== 'undefined' &&
      document.documentElement.classList.contains('motion-off')
    ) {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
      return
    }
    set((s) => ({
      toasts: s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t))
    }))
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
    }, TOAST_EXIT_MS)
  },

  pauseDismiss: (id) => {
    const entry = timers.get(id)
    if (!entry || entry.paused) return
    clearTimeout(entry.timeout)
    entry.remaining = Math.max(0, entry.remaining - (Date.now() - entry.startedAt))
    entry.paused = true
  },

  resumeDismiss: (id) => {
    const entry = timers.get(id)
    if (!entry || !entry.paused) return
    if (entry.remaining <= 0) {
      get().dismiss(id)
      return
    }
    armTimer(id, entry.remaining, get().dismiss)
  }
}))
