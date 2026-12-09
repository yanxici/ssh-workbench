export type FileSaveConflict = 'none' | 'remote-changed'

export interface FileSaveState {
  readonly version: number
  readonly savedVersion: number
  readonly inFlightVersion: number | null
  readonly inFlightId: number | null
  readonly saving: boolean
  readonly conflict: FileSaveConflict
  readonly pendingClose: boolean
  readonly pendingOpenTarget: string | null
  readonly lastError: string | null
}

export type FileSaveEffect =
  | { readonly type: 'startSave'; readonly saveId: number; readonly version: number }
  | {
      readonly type: 'needsFollowupSave'
      readonly currentVersion: number
      readonly savedVersion: number
    }
  | { readonly type: 'allowClose' }
  | { readonly type: 'allowOpenTarget'; readonly target: string }
  | { readonly type: 'ignoredStale'; readonly saveId: number; readonly expectedId: number | null }

export interface FileSaveTransition {
  readonly state: FileSaveState
  readonly effects: readonly FileSaveEffect[]
}

export interface RequestSaveOptions {
  readonly closeAfter?: boolean
  readonly openTargetAfter?: string | null
}

export function createFileSaveState(): FileSaveState {
  return {
    version: 0,
    savedVersion: 0,
    inFlightVersion: null,
    inFlightId: null,
    saving: false,
    conflict: 'none',
    pendingClose: false,
    pendingOpenTarget: null,
    lastError: null
  }
}

export function isFileDirty(state: FileSaveState): boolean {
  return state.version > state.savedVersion
}

export function applyLocalEdit(state: FileSaveState): FileSaveTransition {
  return {
    state: {
      ...state,
      version: state.version + 1,
      lastError: null
    },
    effects: []
  }
}

export function requestSave(
  state: FileSaveState,
  saveId: number,
  opts?: RequestSaveOptions
): FileSaveTransition {
  // 单飞互斥：已有在途保存时绝不覆写 inFlightId / inFlightVersion
  if (state.saving || !Number.isFinite(saveId)) {
    return { state, effects: [] }
  }
  const nextPendingClose =
    opts?.closeAfter !== undefined ? Boolean(opts.closeAfter) : state.pendingClose
  const nextPendingOpenTarget =
    opts?.openTargetAfter !== undefined ? opts.openTargetAfter : state.pendingOpenTarget
  return {
    state: {
      ...state,
      saving: true,
      inFlightVersion: state.version,
      inFlightId: saveId,
      conflict: 'none',
      pendingClose: nextPendingClose,
      pendingOpenTarget: nextPendingOpenTarget,
      lastError: null
    },
    effects: [{ type: 'startSave', saveId, version: state.version }]
  }
}

export function resolveSaveOk(state: FileSaveState, saveId: number): FileSaveTransition {
  if (!state.saving || state.inFlightId !== saveId || state.inFlightVersion === null) {
    return {
      state,
      effects: [{ type: 'ignoredStale', saveId, expectedId: state.inFlightId }]
    }
  }
  // 绝不丢改：仅推进到本次落盘确认的 inFlightVersion，保存期间的新编辑保持脏态
  const nextSavedVersion = Math.max(state.savedVersion, state.inFlightVersion)
  const stillDirty = state.version > nextSavedVersion
  if (stillDirty) {
    return {
      state: {
        ...state,
        savedVersion: nextSavedVersion,
        inFlightVersion: null,
        inFlightId: null,
        saving: false,
        conflict: 'none',
        lastError: null
      },
      effects: [
        {
          type: 'needsFollowupSave',
          currentVersion: state.version,
          savedVersion: nextSavedVersion
        }
      ]
    }
  }

  const effects: FileSaveEffect[] = []
  if (state.pendingOpenTarget !== null) {
    effects.push({ type: 'allowOpenTarget', target: state.pendingOpenTarget })
  }
  if (state.pendingClose) {
    effects.push({ type: 'allowClose' })
  }
  return {
    state: {
      ...state,
      savedVersion: nextSavedVersion,
      inFlightVersion: null,
      inFlightId: null,
      saving: false,
      conflict: 'none',
      pendingClose: false,
      pendingOpenTarget: null,
      lastError: null
    },
    effects
  }
}

export function resolveSaveConflict(state: FileSaveState, saveId: number): FileSaveTransition {
  if (!state.saving || state.inFlightId !== saveId) {
    return {
      state,
      effects: [{ type: 'ignoredStale', saveId, expectedId: state.inFlightId }]
    }
  }
  return {
    state: {
      ...state,
      inFlightVersion: null,
      inFlightId: null,
      saving: false,
      conflict: 'remote-changed',
      pendingClose: false,
      pendingOpenTarget: null
    },
    effects: []
  }
}

export function resolveSaveError(
  state: FileSaveState,
  saveId: number,
  message: string
): FileSaveTransition {
  if (!state.saving || state.inFlightId !== saveId) {
    return {
      state,
      effects: [{ type: 'ignoredStale', saveId, expectedId: state.inFlightId }]
    }
  }
  return {
    state: {
      ...state,
      inFlightVersion: null,
      inFlightId: null,
      saving: false,
      pendingClose: false,
      pendingOpenTarget: null,
      lastError: message
    },
    effects: []
  }
}

export function clearConflict(state: FileSaveState): FileSaveTransition {
  if (state.conflict === 'none') {
    return { state, effects: [] }
  }
  return {
    state: {
      ...state,
      conflict: 'none'
    },
    effects: []
  }
}

export function markReloaded(state: FileSaveState): FileSaveTransition {
  return {
    state: {
      ...state,
      savedVersion: state.version,
      inFlightVersion: null,
      inFlightId: null,
      saving: false,
      conflict: 'none',
      pendingClose: false,
      pendingOpenTarget: null,
      lastError: null
    },
    effects: []
  }
}

export function cancelPendingClose(state: FileSaveState): FileSaveTransition {
  if (!state.pendingClose && state.pendingOpenTarget === null) {
    return { state, effects: [] }
  }
  return {
    state: {
      ...state,
      pendingClose: false,
      pendingOpenTarget: null
    },
    effects: []
  }
}
