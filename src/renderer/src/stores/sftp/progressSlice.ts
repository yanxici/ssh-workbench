import type { StateCreator } from 'zustand'
import type { TransferTask } from '@shared/types'
import { tNow } from '@/i18n/core'
import { useFirmwareStore } from '../firmwareStore'
import { queueTransferNotify } from '@/lib/taskNotify'
import type { SftpState } from './types'

/**
 * 已经发过完成通知的 taskId。
 *
 * 为什么需要：主进程的进度事件有节流队列，同一个 taskId 的终态（done/error）
 * 可能重复到达（applyProgress 里专门为"晚到的旧事件"做了单调保护）。
 * 每多弹一条「传输完成」，用户对这条提示的信任就掉一截。
 *
 * 不清空是有意的：taskId 是每次传输新生成的 uuid，集合增长的速度等于
 * 一次会话里的传输次数（几十到几百），比任何清空时机都便宜。
 */
const notifiedTasks = new Set<string>()

/*
 * 传输完成后的刷新聚合窗口。
 *
 * 300ms 是「一批传完就别再刷」与「单个文件传完要马上看见」的折中：
 * 单文件场景延迟 300ms 无感，批量场景能把 N 次变成 1 次。
 * 用尾沿（每次 done 都重置定时器）而不是首沿，否则大文件陆续完成时会
 * 每 300ms 刷一次，等于没聚合。
 */
const DONE_REFRESH_MS = 300
let doneRefreshTimer: ReturnType<typeof setTimeout> | null = null

function scheduleDoneRefresh(get: () => SftpState): void {
  if (doneRefreshTimer !== null) clearTimeout(doneRefreshTimer)
  doneRefreshTimer = setTimeout(() => {
    doneRefreshTimer = null
    get().bumpTree()
    void get().refreshRemote()
    void get().refreshLocal()
  }, DONE_REFRESH_MS)
}

/** 传输进度汇聚、任务控制与进度浮层 */
export type SftpProgressSlice = Pick<
  SftpState,
  | 'applyProgress'
  | 'setDockCollapsed'
  | 'pauseTask'
  | 'resumeTask'
  | 'cancelTask'
  | 'showDock'
  | 'closeDock'
  | 'dismissTask'
  | 'clearFinished'
>

export const createSftpProgressSlice: StateCreator<SftpState, [], [], SftpProgressSlice> = (
  set,
  get
) => ({
  applyProgress: (e) => {
    /*
     * set() 的 updater 是个纯函数，里面的局部量出门就没了；而下面的通知判定
     * 需要用到「这一帧算出来的终态」。所以用一个外置槽位把它带出来 ——
     * 比在 set 之后再 findIndex 查一遍更稳（并发多个 taskId 时查回来的可能是别人）。
     */
    const slot: { done: TransferTask | null } = { done: null }

    set((s) => {
      const idx = s.transfers.findIndex((t) => t.id === e.taskId)
      const base: TransferTask =
        idx >= 0
          ? s.transfers[idx]
          : {
              id: e.taskId,
              sessionId: e.sessionId,
              direction: e.direction,
              localPath: e.localPath,
              remotePath: e.remotePath,
              transferred: 0,
              total: 0,
              status: 'pending',
              startedAt: Date.now()
            }

      const finished = e.status === 'done' || e.status === 'error' || e.status === 'canceled'
      const updated: TransferTask = {
        ...base,
        // 传输是单调递增的：晚到的旧事件（节流队列）不能把进度条往回拉
        transferred:
          e.status === 'pending'
            ? base.transferred
            : Math.max(base.transferred, Math.max(0, e.transferred || 0)),
        total: e.total > 0 ? e.total : base.total,
        unit: e.unit ?? base.unit,
        status: e.status,
        error: e.error,
        note: e.note ?? base.note,
        speedBps: e.speedBps,
        finishedAt: finished ? Date.now() : base.finishedAt
      }

      if (finished) slot.done = updated
      const next = [...s.transfers]
      if (idx >= 0) next[idx] = updated
      else next.push(updated)
      // 新任务出现时，即使上次手动关掉了浮层也要重新展示进度
      return { transfers: next, dockClosed: idx >= 0 ? s.dockClosed : false }
    })

    /*
     * 传输完成后刷新对应侧的列表，让新文件马上可见。
     * 除了目录列表还要 bumpTree：侧栏的文件树是另一份数据，
     * 只刷目录列表的话，左侧树里看不到刚传上去的文件。
     */
    /*
     * 完成事件做尾部聚合。
     *
     * 一次批量传 200 个文件会来 200 条 done：逐条 bumpTree 就是 200 次
     * treeVersion 递增（每次让侧栏文件树整棵重渲染），逐条 refreshRemote
     * 就是 200 次 force 目录拉取（绕过 30 秒缓存，全是真 IPC + 远端 readdir）。
     * 合到 300ms 的尾沿后，一批传完只刷新一次。
     *
     * 两侧都要刷：一批里可能既有上传又有下载，按最后一条的 direction 只刷一侧
     * 会让另一侧停在旧列表上。
     */
    if (e.status === 'done') scheduleDoneRefresh(get)

    /*
     * 固件上传完成 → 记下远端路径，供后续校验/升级使用。
     *
     * 以前这段逻辑挂在固件面板的组件 useEffect 里：面板一关（含按 Esc）上传
     * 完成态就永远收不到；面板开着时又只比 status，不比对 taskId，第二轮上传
     * 开始后旧记录会把旧固件路径复活。放在这里由 taskId 精确对齐，两个问题一起没。
     */
    const done = slot.done
    if (done && done.status === 'done' && done.direction === 'upload' && done.remotePath) {
      const firmware = useFirmwareStore.getState()
      if (firmware.uploadTaskId === done.id && firmware.uploadedPath !== done.remotePath) {
        firmware.markUploaded(done.remotePath)
      }
    }

    /*
     * 完成/失败的通知。
     *
     * 必须去重：主进程的进度事件有节流队列，同一个 taskId 的 done 可能重复到达
     * （见上面"晚到的旧事件不能把进度条往回拉"那条注释）。这里用一份
     * 已通知过的 taskId 集合挡住重复 —— 每多弹一条"传输完成"，用户对这条
     * 提示的信任就掉一截。
     */
    if (done && !notifiedTasks.has(e.taskId)) {
      notifiedTasks.add(e.taskId)
      const name = done.remotePath || done.localPath || tNow('files.ui.toast.fileFallback')
      const base = name.split(/[\\/]/).pop() || name
      queueTransferNotify({
        sessionId: e.sessionId,
        ok: done.status === 'done',
        bytes: done.total > 0 ? done.total : done.transferred,
        name: base
      })
    }
  },

  setDockCollapsed: (collapsed) => set({ dockCollapsed: collapsed }),

  pauseTask: async (id) => {
    // 先本地置 paused：主进程的下一个分块边界才真正停住，界面不该等着
    set((s) => ({
      transfers: s.transfers.map((t) =>
        t.id === id && (t.status === 'running' || t.status === 'pending')
          ? { ...t, status: 'paused' as const, speedBps: 0 }
          : t
      )
    }))
    await window.api.sftp.pauseTransfer(id)
  },

  resumeTask: async (id) => {
    set((s) => ({
      transfers: s.transfers.map((t) =>
        t.id === id && t.status === 'paused' ? { ...t, status: 'running' as const } : t
      )
    }))
    await window.api.sftp.resumeTransfer(id)
  },

  cancelTask: async (id) => {
    set((s) => ({
      transfers: s.transfers.map((t) =>
        t.id === id && (t.status === 'running' || t.status === 'pending' || t.status === 'paused')
          ? { ...t, status: 'canceled' as const, speedBps: 0, finishedAt: Date.now() }
          : t
      )
    }))
    await window.api.sftp.cancelTransfer(id)
  },

  showDock: () => set({ dockClosed: false, dockCollapsed: false }),

  closeDock: () =>
    set((s) => ({
      dockClosed: true,
      transfers: s.transfers.filter(
        (t) => t.status === 'pending' || t.status === 'running' || t.status === 'paused'
      )
    })),

  dismissTask: (id) =>
    set((s) => ({ transfers: s.transfers.filter((t) => t.id !== id) })),

  clearFinished: () =>
    set((s) => ({
      transfers: s.transfers.filter(
        (t) => t.status === 'pending' || t.status === 'running' || t.status === 'paused'
      )
    }))
})
