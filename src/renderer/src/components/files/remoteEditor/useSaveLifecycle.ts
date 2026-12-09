import { useEffect, useRef } from 'react'
import type { EditorConflict, EditorTabMeta } from '@/stores/sftpStore'
import {
  applyLocalEdit,
  clearConflict,
  createFileSaveState,
  isFileDirty,
  markReloaded,
  requestSave,
  resolveSaveConflict,
  resolveSaveError,
  resolveSaveOk,
  type FileSaveState,
  type FileSaveTransition
} from '@shared/stateMachines/fileSaveMachine'
import type { MutRef } from './types'

export type SaveFn = (
  closeAfter: boolean,
  open?: EditorTabMeta,
  overwrite?: EditorConflict
) => Promise<boolean>

export interface SaveLifecycle {
  /** 包装保存入口：保存本身仍由 doSave 执行，这里只记录单飞/结果/待关闭意图 */
  bindSave: (doSave: SaveFn) => SaveFn
  /** 保存在途（编辑器自身标记或状态机在途）时关闭请求一律让路 */
  isBusy: () => boolean
  /** 重载前先对齐保存点，避免旧的脏版本/冲突残留到新内容上 */
  reload: (onReload: () => void) => void
  /** 用户处理完冲突（重载/放弃）时同步清理状态机的冲突标记 */
  resolveConflict: <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => void
  stateRef: MutRef<FileSaveState>
}

// 状态机只需要一个非空目标来记住「保存后要打开别的文件」的意图，具体元数据仍由 doSave 携带
const PENDING_OPEN_TARGET = 'pending-open'

// 模块级提交函数：放在 hook 内会成为每次渲染的新闭包，被 effect 依赖检查要求列入依赖
function commitTo(ref: MutRef<FileSaveState>, next: FileSaveTransition): void {
  ref.current = next.state
}

/*
 * fileSaveMachine 作为保存/脏态/冲突/重载/关闭的协调账本。
 *
 * 取舍：doSave 函数体被回归脚本原样抠进沙箱执行，不能往里塞新依赖，
 * 所以状态机挂在外围——入口前 requestSave、出口按结果 resolve，脏态与
 * 冲突从既有的 dirty / conflict 信号同步。状态只放在 ref 里，不触发额外渲染。
 * allowClose / allowOpenTarget 副作用不在这里执行：doSave 已自行收尾，重复执行会二次关闭。
 */
export function useSaveLifecycle({
  dirty,
  conflict,
  revision,
  savingRef
}: {
  dirty: boolean
  conflict: EditorConflict | null | undefined
  revision: number
  savingRef: MutRef<boolean>
}): SaveLifecycle {
  const stateRef = useRef<FileSaveState>(createFileSaveState())
  const saveSeqRef = useRef(0)
  const lastRevisionRef = useRef(revision)
  const commit = (next: FileSaveTransition): void => commitTo(stateRef, next)

  /*
   * 编辑器的脏标记来自 CodeMirror 保存点比对：变脏即记一次本地编辑；
   * 撤销回保存点（变干净且无在途保存）时把保存点对齐到当前版本。
   */
  useEffect(() => {
    const state = stateRef.current
    if (dirty && !isFileDirty(state)) {
      commitTo(stateRef, applyLocalEdit(state))
    } else if (!dirty && isFileDirty(state) && !state.saving) {
      commitTo(stateRef, markReloaded(state))
    }
  }, [dirty])

  useEffect(() => {
    const state = stateRef.current
    if (!conflict) {
      commitTo(stateRef, clearConflict(state))
      return
    }
    if (state.conflict !== 'none') return
    /*
     * 冲突由 store 在保存回包时写入，prop 到达时本次保存通常已按失败收尾；
     * 此时补一次登记即可让状态机进入 remote-changed，而不影响真实保存流程。
     */
    if (state.saving && state.inFlightId !== null) {
      commitTo(stateRef, resolveSaveConflict(state, state.inFlightId))
      return
    }
    saveSeqRef.current += 1
    const id = saveSeqRef.current
    commitTo(stateRef, resolveSaveConflict(requestSave(state, id).state, id))
  }, [conflict])

  useEffect(() => {
    if (revision === lastRevisionRef.current) return
    lastRevisionRef.current = revision
    commitTo(stateRef, markReloaded(stateRef.current))
  }, [revision])

  const bindSave = (doSave: SaveFn): SaveFn => {
    return async (closeAfter, open, overwrite) => {
      saveSeqRef.current += 1
      const id = saveSeqRef.current
      // 已有在途保存时 requestSave 不覆写在途 id，本次结果会被当作过期回包忽略
      commit(
        requestSave(stateRef.current, id, {
          closeAfter,
          openTargetAfter: open ? PENDING_OPEN_TARGET : null
        })
      )
      try {
        const ok = await doSave(closeAfter, open, overwrite)
        commit(
          ok
            ? resolveSaveOk(stateRef.current, id)
            : resolveSaveError(stateRef.current, id, 'save-not-committed')
        )
        return ok
      } catch (err) {
        commit(resolveSaveError(stateRef.current, id, String(err)))
        throw err
      }
    }
  }

  const isBusy = (): boolean => savingRef.current || stateRef.current.saving

  const reload = (onReload: () => void): void => {
    commit(markReloaded(stateRef.current))
    onReload()
  }

  const resolveConflict =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      commit(clearConflict(stateRef.current))
      fn(...args)
    }

  return { bindSave, isBusy, reload, resolveConflict, stateRef }
}
