export type StreamPhase = 'idle' | 'streaming' | 'done' | 'cancelled' | 'error'
export type StreamMode = 'gzip' | 'sftp'

export interface StreamChunkState {
  readonly activeStreamId: string | null
  readonly phase: StreamPhase
  readonly mode: StreamMode
  readonly expectedSeq: number
  readonly receivedBytes: number
  readonly totalBytes: number
  readonly pendingChunks: Readonly<Record<number, number>>
  readonly gzipConsecutiveFailures: number
  readonly gzipBreakerTripped: boolean
  readonly breakerThreshold: number
}

export interface StreamControlResult {
  readonly state: StreamChunkState
  readonly accepted: boolean
}

export interface StreamChunkAcceptResult {
  readonly state: StreamChunkState
  readonly accepted: boolean
  readonly drainedSeqs: ReadonlyArray<number>
  readonly addedBytes: number
  readonly duplicate: boolean
}

export interface StreamFailResult {
  readonly state: StreamChunkState
  readonly accepted: boolean
  readonly breakerTripped: boolean
  readonly reason: string
}

const DEFAULT_BREAKER_THRESHOLD = 3

export function createStreamChunkState(
  breakerThreshold = DEFAULT_BREAKER_THRESHOLD
): StreamChunkState {
  const normalizedThreshold =
    Number.isInteger(breakerThreshold) && breakerThreshold >= 1
      ? breakerThreshold
      : DEFAULT_BREAKER_THRESHOLD
  return {
    activeStreamId: null,
    phase: 'idle',
    mode: 'gzip',
    expectedSeq: 0,
    receivedBytes: 0,
    totalBytes: 0,
    pendingChunks: {},
    gzipConsecutiveFailures: 0,
    gzipBreakerTripped: false,
    breakerThreshold: normalizedThreshold
  }
}

export function beginStream(
  state: StreamChunkState,
  streamId: string,
  mode: StreamMode,
  totalBytes: number
): StreamControlResult {
  if (!streamId) {
    return { state, accepted: false }
  }
  const normalizedTotal =
    Number.isFinite(totalBytes) && totalBytes >= 0 ? Math.floor(totalBytes) : 0
  return {
    state: {
      ...state,
      activeStreamId: streamId,
      phase: 'streaming',
      mode,
      expectedSeq: 0,
      receivedBytes: 0,
      totalBytes: normalizedTotal,
      pendingChunks: {}
    },
    accepted: true
  }
}

export function acceptChunk(
  state: StreamChunkState,
  streamId: string,
  seq: number,
  byteLen: number
): StreamChunkAcceptResult {
  if (state.phase !== 'streaming' || state.activeStreamId !== streamId) {
    return { state, accepted: false, drainedSeqs: [], addedBytes: 0, duplicate: false }
  }
  if (!Number.isInteger(seq) || seq < 0 || !Number.isFinite(byteLen) || byteLen < 0) {
    return { state, accepted: false, drainedSeqs: [], addedBytes: 0, duplicate: false }
  }
  // 已冲刷分片（seq < expectedSeq）与乱序暂存分片（pendingChunks）即可 O(1) 严格去重，避免大文件 O(N²) 数组拷贝
  if (
    seq < state.expectedSeq ||
    Object.prototype.hasOwnProperty.call(state.pendingChunks, seq)
  ) {
    return { state, accepted: false, drainedSeqs: [], addedBytes: 0, duplicate: true }
  }

  const normalizedLen = Math.floor(byteLen)
  const nextPending: Record<number, number> = { ...state.pendingChunks }

  if (seq > state.expectedSeq) {
    nextPending[seq] = normalizedLen
    return {
      state: {
        ...state,
        pendingChunks: nextPending
      },
      accepted: true,
      drainedSeqs: [],
      addedBytes: 0,
      duplicate: false
    }
  }

  const drainedSeqs: number[] = [seq]
  let addedBytes = normalizedLen
  let nextExpected = state.expectedSeq + 1
  while (Object.prototype.hasOwnProperty.call(nextPending, nextExpected)) {
    addedBytes += nextPending[nextExpected]
    delete nextPending[nextExpected]
    drainedSeqs.push(nextExpected)
    nextExpected += 1
  }

  return {
    state: {
      ...state,
      expectedSeq: nextExpected,
      receivedBytes: state.receivedBytes + addedBytes,
      pendingChunks: nextPending
    },
    accepted: true,
    drainedSeqs,
    addedBytes,
    duplicate: false
  }
}

export function finishStream(
  state: StreamChunkState,
  streamId: string
): StreamControlResult {
  if (state.phase !== 'streaming' || state.activeStreamId !== streamId) {
    return { state, accepted: false }
  }
  return {
    state: {
      ...state,
      phase: 'done',
      pendingChunks: {},
      gzipConsecutiveFailures: state.mode === 'gzip' ? 0 : state.gzipConsecutiveFailures
    },
    accepted: true
  }
}

export function cancelStream(
  state: StreamChunkState,
  streamId: string
): StreamControlResult {
  if (state.phase !== 'streaming' || state.activeStreamId !== streamId) {
    return { state, accepted: false }
  }
  // 用户取消不是传输故障，绝不能计入 gzip 连续失败或误触发熔断
  return {
    state: {
      ...state,
      phase: 'cancelled',
      pendingChunks: {}
    },
    accepted: true
  }
}

export function failStream(
  state: StreamChunkState,
  streamId: string,
  reason: string,
  countsAsGzipFailure: boolean
): StreamFailResult {
  if (state.phase !== 'streaming' || state.activeStreamId !== streamId) {
    return {
      state,
      accepted: false,
      breakerTripped: state.gzipBreakerTripped,
      reason
    }
  }
  const shouldIncrement = countsAsGzipFailure && state.mode === 'gzip'
  const nextFailures = shouldIncrement
    ? state.gzipConsecutiveFailures + 1
    : state.gzipConsecutiveFailures
  const nextTripped = state.gzipBreakerTripped || nextFailures >= state.breakerThreshold
  return {
    state: {
      ...state,
      phase: 'error',
      pendingChunks: {},
      gzipConsecutiveFailures: nextFailures,
      gzipBreakerTripped: nextTripped
    },
    accepted: true,
    breakerTripped: nextTripped,
    reason
  }
}
