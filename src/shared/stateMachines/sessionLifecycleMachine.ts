export type SessionLifecyclePhase = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'closed'

export interface TerminalSize {
  readonly cols: number
  readonly rows: number
}

export interface SessionLifecycleState {
  readonly phase: SessionLifecyclePhase
  readonly pendingResize: TerminalSize | null
  readonly appliedResize: TerminalSize | null
  readonly zmodemActive: boolean
  readonly zmodemRunId: number
  readonly reconnectAttempt: number
  readonly cancelled: boolean
}

export type SessionLifecycleAction =
  | { readonly type: 'applyResize'; readonly cols: number; readonly rows: number }
  | { readonly type: 'flushResize'; readonly cols: number; readonly rows: number }
  | { readonly type: 'abortZmodem'; readonly runId: number }

export interface SessionLifecycleTransition {
  readonly state: SessionLifecycleState
  readonly accepted: boolean
  readonly actions: readonly SessionLifecycleAction[]
}

export function normalizeTerminalSize(cols: number, rows: number): TerminalSize | null {
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) {
    return null
  }
  const nextCols = Math.floor(cols)
  const nextRows = Math.floor(rows)
  if (nextCols <= 0 || nextRows <= 0) return null
  return { cols: nextCols, rows: nextRows }
}

export function createSessionLifecycleState(): SessionLifecycleState {
  return {
    phase: 'idle',
    pendingResize: null,
    appliedResize: null,
    zmodemActive: false,
    zmodemRunId: 0,
    reconnectAttempt: 0,
    cancelled: false
  }
}

export function beginConnect(state: SessionLifecycleState): SessionLifecycleTransition {
  if (state.cancelled || state.phase === 'closed') {
    return { state, accepted: false, actions: [] }
  }
  if (state.phase !== 'idle' && state.phase !== 'reconnecting') {
    return { state, accepted: false, actions: [] }
  }
  return {
    state: {
      ...state,
      phase: 'connecting'
    },
    accepted: true,
    actions: []
  }
}

export function requestResize(
  state: SessionLifecycleState,
  cols: number,
  rows: number
): SessionLifecycleTransition {
  const normalized = normalizeTerminalSize(cols, rows)
  if (!normalized || state.cancelled || state.phase === 'closed') {
    return { state, accepted: false, actions: [] }
  }
  if (state.phase === 'ready') {
    return {
      state: {
        ...state,
        appliedResize: normalized,
        pendingResize: null
      },
      accepted: true,
      actions: [{ type: 'applyResize', cols: normalized.cols, rows: normalized.rows }]
    }
  }
  // 建连/重连期挂起最新合法尺寸，待 markReady 时一次性冲刷到远端 PTY
  return {
    state: {
      ...state,
      pendingResize: normalized
    },
    accepted: true,
    actions: []
  }
}

export function markReady(state: SessionLifecycleState): SessionLifecycleTransition {
  if (state.cancelled || state.phase === 'closed') {
    return { state, accepted: false, actions: [] }
  }
  if (state.phase !== 'connecting' && state.phase !== 'reconnecting') {
    return { state, accepted: false, actions: [] }
  }
  const pending = state.pendingResize
  if (pending !== null) {
    return {
      state: {
        ...state,
        phase: 'ready',
        appliedResize: pending,
        pendingResize: null,
        reconnectAttempt: 0
      },
      accepted: true,
      actions: [{ type: 'flushResize', cols: pending.cols, rows: pending.rows }]
    }
  }
  return {
    state: {
      ...state,
      phase: 'ready',
      reconnectAttempt: 0
    },
    accepted: true,
    actions: []
  }
}

export function beginReconnect(state: SessionLifecycleState): SessionLifecycleTransition {
  if (state.cancelled || state.phase === 'closed' || state.phase === 'idle') {
    return { state, accepted: false, actions: [] }
  }
  const actions: SessionLifecycleAction[] = state.zmodemActive
    ? [{ type: 'abortZmodem', runId: state.zmodemRunId }]
    : []
  return {
    state: {
      ...state,
      phase: 'reconnecting',
      zmodemActive: false,
      reconnectAttempt: state.reconnectAttempt + 1
    },
    accepted: true,
    actions
  }
}

export function enterZmodem(
  state: SessionLifecycleState,
  runId: number
): SessionLifecycleTransition {
  if (
    state.cancelled ||
    state.phase !== 'ready' ||
    state.zmodemActive ||
    !Number.isInteger(runId) ||
    runId <= 0
  ) {
    return { state, accepted: false, actions: [] }
  }
  return {
    state: {
      ...state,
      zmodemActive: true,
      zmodemRunId: runId
    },
    accepted: true,
    actions: []
  }
}

export function finishZmodem(
  state: SessionLifecycleState,
  runId: number
): SessionLifecycleTransition {
  if (!state.zmodemActive || state.zmodemRunId !== runId) {
    return { state, accepted: false, actions: [] }
  }
  return {
    state: {
      ...state,
      zmodemActive: false
    },
    accepted: true,
    actions: []
  }
}

export function cancelSession(state: SessionLifecycleState): SessionLifecycleTransition {
  if (state.cancelled && state.phase === 'closed') {
    return { state, accepted: false, actions: [] }
  }
  const actions: SessionLifecycleAction[] = state.zmodemActive
    ? [{ type: 'abortZmodem', runId: state.zmodemRunId }]
    : []
  return {
    state: {
      ...state,
      phase: 'closed',
      pendingResize: null,
      zmodemActive: false,
      cancelled: true
    },
    accepted: true,
    actions
  }
}

export function markClosed(state: SessionLifecycleState): SessionLifecycleTransition {
  if (state.phase === 'closed') {
    return { state, accepted: false, actions: [] }
  }
  const actions: SessionLifecycleAction[] = state.zmodemActive
    ? [{ type: 'abortZmodem', runId: state.zmodemRunId }]
    : []
  return {
    state: {
      ...state,
      phase: 'closed',
      pendingResize: null,
      zmodemActive: false
    },
    accepted: true,
    actions
  }
}
