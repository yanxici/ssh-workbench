import type * as React from 'react'
import { useEffect, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import { useSftpStore } from '@/stores/sftpStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { UploadTargetDialog } from './UploadTargetDialog'
import { useUploadTarget } from './useUploadTarget'
import { useI18n } from '@/i18n'
import { FileFilterBar } from './FileFilterBar'
import { isUnsafeForTerminal, shellQuote, type FlatRow } from './sessionFileTree/treeHelpers'
import { useTreeData } from './sessionFileTree/useTreeData'
import { useTreeNavigation } from './sessionFileTree/useTreeNavigation'
import { TreeRow } from './sessionFileTree/TreeRow'
import { TreePathBar, TreeToolbar } from './sessionFileTree/TreeToolbar'
import {
  TreeErrorRow,
  TreeLoadingRow,
  TreeNoMatchRow,
  TreeSyncingRow
} from './sessionFileTree/TreeStatusRows'

/**
 * 终端左侧的会话文件树（连接会话后自动打开，可折叠）。
 * - 根为 `/`，自动展开到远端 home（可从 home 逐级往上浏览）
 * - 目录懒加载：点开箭头才拉取子目录
 * - 顶部路径栏显示当前目录（默认 home）
 * - 双击：目录展开/收起并让终端同步 cd 到该目录，文件打开远程编辑器
 * - 右键：编辑 / 上传到此处 / 新建文件夹 / 下载 / 重命名 / 权限 / 删除
 * - 刷新机制：操作后 bump 全局 treeVersion，各级目录重新拉取（展开结构保留）
 * - 虚拟化：递归层级拍平成一维行数组后虚拟滚动。旧实现靠 LIMIT=300 截断 +「展开全部」
 *   换流畅度，node_modules / /proc 点开全部后照样卡死；拍平后 DOM 只有视口内几十行。
 *
 * 本文件只做编排：数据/懒加载在 sessionFileTree/useTreeData，虚拟滚动与键盘导航在
 * useTreeNavigation，单行与右键操作在 TreeRow / useTreeRowActions。
 */
export function SessionFileTree({
  sessionId,
  title,
  onClose,
  onOpenTransfer
}: {
  sessionId: string
  title: string
  onClose: () => void
  onOpenTransfer: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const version = useSftpStore((s) => s.treeVersion)
  const bumpTree = useSftpStore((s) => s.bumpTree)
  const syncMode = useSftpStore((s) => s.syncMode)
  const openEditor = useSftpStore((s) => s.openEditor)
  const downloadTo = useSftpStore((s) => s.downloadTo)
  /** 所属会话的连接状态：连接中不发 SFTP 请求，就绪后自动加载 */
  const sessionStatus = useSessionStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.status ?? 'disconnected'
  )

  /*
   * 树一挂载就对齐一次通道模式：降级事件可能发生在这棵树打开之前
   * （比如用户先上传过一个文件），只靠订阅会一直不显示角标。
   */
  useEffect(() => {
    if (sessionStatus === 'connected') void syncMode(sessionId)
  }, [sessionId, sessionStatus, syncMode])

  const [filter, setFilter] = useState('')
  const filterNeedle = filter.trim().toLowerCase()

  const {
    ready,
    error,
    selected,
    setSelected,
    setAttempt,
    loadingLevels,
    currentDir,
    setCurrentDir,
    openDirs,
    focusPath,
    setFocusPath,
    toggleDir,
    retryDir,
    rows,
    rootCount
  } = useTreeData({ sessionId, sessionStatus, version, filterNeedle })

  const filterCount = filterNeedle ? rootCount : null

  const { scrollRef, virtualizer, navigate, onFocusRow } = useTreeNavigation({
    rows,
    openDirs,
    toggleDir,
    focusPath,
    setFocusPath,
    setSelected
  })

  /** 刷新：未就绪/出错时重跑初始化，否则整体重列目录 */
  const refresh = (): void => {
    if (error || !ready) setAttempt((n) => n + 1)
    else bumpTree()
  }

  /**
   * 上传：先确认目标目录，再弹系统的本地文件选择框。
   *
   * 「确认目标目录」这套状态机与文件侧栏共用 useUploadTarget，
   * 真正的传输链路在 sftpStore.uploadFileDialog。
   */
  const uploadTarget = useUploadTarget(sessionId, bumpTree)
  const selectedDir = (): string | undefined =>
    selected?.type === 'directory' ? selected.path : (currentDir ?? undefined)

  const beginUpload = (preferred?: string): Promise<void> =>
    uploadTarget.request(
      preferred ?? selectedDir(),
      preferred ? t('files.ui.explorer.targetFromSelection', { dir: preferred }) : undefined
    )

  const handleUpload = (): void => {
    void beginUpload()
  }

  /** 上传文件夹：先确认远端目标目录（可逐级进子目录），再选本地文件夹 */
  const handleUploadFolder = async (): Promise<void> => {
    const dir = selectedDir()
    await uploadTarget.request(
      dir,
      dir
        ? t('files.ui.explorer.targetFromSelection', { dir })
        : t('files.ui.explorer.pickFolderHint'),
      'folder'
    )
  }

  /** 双击目录：更新路径栏，并让终端 cd 过去 */
  const enterDir = (dir: string): void => {
    setCurrentDir(dir)
    if (isUnsafeForTerminal(dir)) {
      useToastStore.getState().push({
        kind: 'error',
        title: t('files.ui.tree.cdBlocked'),
        detail: t('files.ui.tree.cdBlockedDetail')
      })
      return
    }
    void call(window.api.session.write(sessionId, `cd ${shellQuote(dir)}\r`), {
      errorTitle: t('files.ui.tree.cdFailed')
    })
  }

  const handleDownload = (): void => {
    if (!selected) return
    void downloadTo(sessionId, [selected.path])
  }

  const openFile = (f: RemoteFile): void => {
    void openEditor(sessionId, f.path)
  }
  const uploadTo = (dir: string): void => {
    void beginUpload(dir)
  }

  const renderRow = (row: FlatRow, idx: number): React.JSX.Element => {
    switch (row.kind) {
      case 'file':
        return (
          <TreeRow
            file={row.file}
            depth={row.depth}
            index={idx}
            expanded={openDirs.has(row.file.path)}
            selected={selected?.path === row.file.path}
            sessionId={sessionId}
            onToggle={toggleDir}
            onSelect={setSelected}
            onFocusRow={onFocusRow}
            onNavigate={navigate}
            onOpenFile={openFile}
            onEnterDir={enterDir}
            onRefresh={bumpTree}
            onUploadTo={uploadTo}
          />
        )
      case 'loading':
        return <TreeLoadingRow depth={row.depth} />
      case 'error':
        return (
          <TreeErrorRow depth={row.depth} message={row.message} onRetry={() => retryDir(row.dir)} />
        )
      case 'syncing':
        return <TreeSyncingRow depth={row.depth} />
      case 'noMatch':
        return <TreeNoMatchRow />
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <TreeToolbar
        sessionId={sessionId}
        title={title}
        selected={selected}
        loadingLevels={loadingLevels}
        onUpload={handleUpload}
        onUploadFolder={() => void handleUploadFolder()}
        onDownload={handleDownload}
        onRefresh={refresh}
        onOpenTransfer={onOpenTransfer}
        onClose={onClose}
      />

      <FileFilterBar value={filter} onChange={setFilter} shown={filterCount ?? 0} />

      <TreePathBar currentDir={currentDir} />

      <div
        ref={scrollRef}
        className="scroll-thin min-h-0 flex-1 overflow-auto"
        onClick={() => setSelected(null)}
      >
        {sessionStatus === 'connecting' ? (
          <div className="flex items-center justify-center gap-2 py-6 text-2xs text-ink-3">
            <Loader2 size={12} className="animate-spin" />
            {t('files.ui.tree.waitingConnect')}
          </div>
        ) : sessionStatus === 'error' || sessionStatus === 'disconnected' ? (
          <div className="px-3 py-4 text-2xs leading-relaxed text-ink-3">
            {sessionStatus === 'error'
              ? t('files.ui.tree.sessionFailed')
              : t('files.ui.tree.sessionDisconnected')}
            <div className="mt-1 text-ink-3/70">{t('files.ui.tree.reconnectHint')}</div>
          </div>
        ) : error ? (
          <div className="flex flex-col items-start gap-2 px-3 py-4">
            <div className="text-2xs leading-relaxed text-ink-3">{error}</div>
            <button
              className="flex items-center gap-1 rounded-sm border border-edge px-2 py-1 text-2xs text-ink-2 transition-colors hover:bg-hover hover:text-ink"
              onClick={() => setAttempt((n) => n + 1)}
            >
              <RefreshCw size={11} />
              {t('files.ui.retry')}
            </button>
          </div>
        ) : ready ? (
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((v) => (
              <div
                key={v.key}
                ref={virtualizer.measureElement}
                data-index={v.index}
                className="absolute left-0 top-0 w-full"
                style={{ transform: `translateY(${v.start}px)` }}
              >
                {renderRow(rows[v.index], v.index)}
              </div>
            ))}
          </div>
        ) : (
          <div className="flex items-center justify-center gap-2 py-6 text-2xs text-ink-3">
            <Loader2 size={12} className="animate-spin" />
            {t('files.ui.loading')}
          </div>
        )}
      </div>

      {/*
       * 上传目标目录确认（选完目录才弹本地文件选择框）
       */}
      <UploadTargetDialog {...uploadTarget.dialogProps} />
    </div>
  )
}
