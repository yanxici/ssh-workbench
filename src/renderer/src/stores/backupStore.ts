import { create } from 'zustand'
import type { BackupDetail, BackupDiffResult, BackupMeta } from '@shared/types'
import { tNow } from '@/i18n/core'
import { call } from '@/lib/ipc'
import { pickSshSession, useSessionStore } from './sessionStore'
import { useToastStore } from './toastStore'

/**
 * 配置备份对比状态：备份列表 + 详情 + 与设备当前内容的差异。
 * 备份内容由主进程内联存储（userData/backups/*.json）。
 */

let singleDiffSeq = 0
let allDiffSeq = 0

interface BackupState {
  panelOpen: boolean
  loading: boolean
  backups: BackupMeta[]
  selectedId: string | null
  detail: BackupDetail | null

  /** 用于「与设备对比」的在线会话 */
  compareSessionId: string | null
  diffPath: string | null
  diff: BackupDiffResult | null
  diffing: boolean
  /** 每个文件的对比结果（path -> result） */
  diffs: Record<string, BackupDiffResult>
  diffAllRunning: boolean
  /** 还原在途：期间禁止重入，按钮统一禁用 */
  restoring: boolean
  /** 本次正在还原的路径；行级按钮据此显示「还原中…」 */
  restoringPaths: string[]
  /** 本次还原属于哪份备份：切到另一份备份时，同名路径不能误显示“还原中” */
  restoringBackupId: string | null

  createOpen: boolean

  togglePanel: () => void
  load: () => Promise<void>
  select: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
  setCompareSessionId: (id: string) => void
  runDiff: (path: string) => Promise<void>
  diffAll: () => Promise<void>
  restore: (paths: string[]) => Promise<void>
  setCreateOpen: (open: boolean) => void
  create: (sessionId: string, name: string, paths: string[]) => Promise<boolean>
}

export const useBackupStore = create<BackupState>()((set, get) => ({
  panelOpen: false,
  loading: false,
  backups: [],
  selectedId: null,
  detail: null,

  compareSessionId: null,
  diffPath: null,
  diff: null,
  diffing: false,
  diffs: {},
  diffAllRunning: false,
  restoring: false,
  restoringPaths: [],
  restoringBackupId: null,

  createOpen: false,

  togglePanel: () => {
    const next = !get().panelOpen
    set({ panelOpen: next })
    if (next) {
      void get().load()
      // 默认对比会话 = 当前活动在线会话
      if (!get().compareSessionId) {
        const target = pickSshSession()
        if (target) set({ compareSessionId: target.id })
      }
    }
  },

  load: async () => {
    set({ loading: true })
    const list = await call(window.api.backups.list(), {
      errorTitle: tNow('panel.backup.loadError')
    })
    set({ loading: false, backups: list ?? [] })
  },

  select: async (id) => {
    singleDiffSeq += 1
    allDiffSeq += 1
    set({
      selectedId: id,
      detail: null,
      diff: null,
      diffPath: null,
      diffs: {},
      diffing: false,
      diffAllRunning: false
    })
    const detail = await call(window.api.backups.detail(id), {
      errorTitle: tNow('panel.backup.readError')
    })
    // 防止竞态：读取期间用户又点了别的备份
    if (detail && get().selectedId === id) set({ detail })
  },

  remove: async (id) => {
    const ok = await call(window.api.backups.remove(id), {
      errorTitle: tNow('panel.backup.removeError')
    })
    if (ok !== null) {
      if (get().selectedId === id) {
        singleDiffSeq += 1
        allDiffSeq += 1
      }
      set((s) => ({
        backups: s.backups.filter((b) => b.id !== id),
        selectedId: s.selectedId === id ? null : s.selectedId,
        detail: s.selectedId === id ? null : s.detail,
        diff: s.selectedId === id ? null : s.diff,
        diffPath: s.selectedId === id ? null : s.diffPath,
        diffs: s.selectedId === id ? {} : s.diffs,
        diffing: s.selectedId === id ? false : s.diffing,
        diffAllRunning: s.selectedId === id ? false : s.diffAllRunning
      }))
    }
  },

  setCompareSessionId: (compareSessionId) => {
    singleDiffSeq += 1
    allDiffSeq += 1
    set({
      compareSessionId,
      diff: null,
      diffPath: null,
      diffs: {},
      diffing: false,
      diffAllRunning: false
    })
  },

  runDiff: async (path) => {
    const { selectedId, compareSessionId } = get()
    if (!selectedId || !compareSessionId) {
      useToastStore.getState().push({ kind: 'warning', title: tNow('panel.backup.needCompareSession') })
      return
    }
    const seq = ++singleDiffSeq
    set({ diffing: true })
    const diff = await call(window.api.backups.diff(selectedId, path, compareSessionId), {
      errorTitle: tNow('panel.backup.diffErrorTitle')
    })
    const cur = get()
    const stillSame =
      singleDiffSeq === seq &&
      cur.selectedId === selectedId &&
      cur.compareSessionId === compareSessionId
    if (!stillSame) return
    set({ diffing: false })
    if (diff) {
      set((s) => ({ diff, diffPath: path, diffs: { ...s.diffs, [path]: diff } }))
    }
  },

  diffAll: async () => {
    const { selectedId, compareSessionId, detail, diffAllRunning } = get()
    if (!selectedId || !compareSessionId || !detail?.files || diffAllRunning) {
      if (!compareSessionId) {
        useToastStore.getState().push({ kind: 'warning', title: tNow('panel.backup.needCompareSession') })
      }
      return
    }
    const seq = ++allDiffSeq
    const isCurrent = (): boolean => {
      const cur = get()
      return (
        allDiffSeq === seq &&
        cur.selectedId === selectedId &&
        cur.compareSessionId === compareSessionId
      )
    }
    set({ diffAllRunning: true })
    // 小并发拉取：配置数量一般不多，4 路并发兼顾速度与设备负载
    const queue = [...detail.files]
    const worker = async (): Promise<void> => {
      for (;;) {
        const file = queue.shift()
        if (!file || !isCurrent()) return
        const diff = await call(window.api.backups.diff(selectedId, file.path, compareSessionId), {
          silent: true
        })
        if (diff && isCurrent()) {
          set((s) => ({ diffs: { ...s.diffs, [file.path]: diff } }))
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker))
    if (isCurrent()) set({ diffAllRunning: false })
  },

  restore: async (paths) => {
    // 防重入：一个还原还没结束就再点，会把同一批文件写两遍
    if (get().restoring) return
    const { selectedId, compareSessionId } = get()
    /*
     * 目标会话必须是「此刻仍连着」的那一个。
     * 弹窗期间用户可能把它关了、或者换了一台设备 —— 这时把路径交给
     * compareSessionId 就是往另一台机器写文件（原文件还被改名成 .bak）。
     */
    const target = useSessionStore
      .getState()
      .sessions.find((s) => s.id === compareSessionId && s.status === 'connected')
    if (!selectedId || !target) {
      useToastStore.getState().push({ kind: 'warning', title: tNow('panel.backup.needRestoreSession') })
      return
    }
    set({ restoring: true, restoringPaths: paths, restoringBackupId: selectedId })
    try {
      const res = await call(window.api.backups.restore(selectedId, target.id, paths), {
        errorTitle: tNow('panel.backup.restoreError')
      })
      if (res) {
        useToastStore.getState().push(
          res.failed.length === 0
            ? {
                kind: 'success',
                title: tNow('panel.backup.restoredOk', { count: res.restored }),
                detail: tNow('panel.backup.restoredOkDetail')
              }
            : {
                kind: 'warning',
                title: tNow('panel.backup.restoredPartial', {
                  ok: res.restored,
                  fail: res.failed.length
                }),
                detail: res.failed
                  .map((f) =>
                    tNow('panel.backup.restoredFailLine', { path: f.path, error: f.error })
                  )
                  .join('\n')
              }
        )
        // 还原后刷新差异视图：若还原途中已切到另一份备份，不误刷无关备份
        const { diffPath, selectedId: currentSelectedId } = get()
        if (diffPath && currentSelectedId === selectedId) void get().runDiff(diffPath)
      }
    } finally {
      set({ restoring: false, restoringPaths: [], restoringBackupId: null })
    }
  },

  setCreateOpen: (createOpen) => set({ createOpen }),

  create: async (sessionId, name, paths) => {
    const cleanPaths = paths.map((p) => p.trim()).filter(Boolean)
    if (!sessionId || cleanPaths.length === 0) {
      useToastStore.getState().push({ kind: 'warning', title: tNow('panel.backup.createMissing') })
      return false
    }
    const res = await window.api.backups.create(sessionId, name, cleanPaths)
    if (!res.ok) {
      /*
       * 取消不是错误：用户点了「取消」，不该弹一条红色失败提示。
       * 哨兵字符串与主进程 ssh/configBackup.ts 的 BACKUP_CANCELED 保持一致。
       */
      if (res.error === 'BACKUP_CANCELED') {
        useToastStore.getState().push({
          kind: 'warning',
          title: tNow('panel.backup.createCanceled')
        })
      } else {
        useToastStore.getState().push({
          kind: 'error',
          title: tNow('panel.backup.createError'),
          detail: res.error
        })
      }
      return false
    }
    const detail = res.data
    await get().load()
    set({
      selectedId: detail.id,
      detail,
      createOpen: false,
      diffs: {},
      diff: null,
      diffPath: null
    })
    useToastStore.getState().push({
      kind: 'success',
      title: tNow('panel.backup.createdOk', {
        count: detail.fileCount,
        sizeKb: (detail.totalSize / 1024).toFixed(1)
      }),
      detail: detail.files.some((f) => f.error)
        ? tNow('panel.backup.createdPartialDetail', {
            count: detail.files.filter((f) => f.error).length
          })
        : undefined
    })
    return true
  }
}))
