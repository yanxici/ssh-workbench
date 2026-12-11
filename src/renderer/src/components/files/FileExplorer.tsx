import type * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { LayoutGrid, Loader2 } from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import type { SessionUi } from '@/stores/sessionStore'
import { isLocalSession } from '@/stores/sessionStore'
import { busyPathKey, useSftpStore } from '@/stores/sftpStore'
import { cn } from '@/lib/utils'
import { UploadTargetDialog } from './UploadTargetDialog'
import { TransferTab } from './TransferTab'
import { FileFilterBar } from './FileFilterBar'
import { useI18n } from '@/i18n'
import { ContextMenu, useContextMenu } from '@/components/ui'
import { rowKey, targetDir } from './fileExplorer/explorerHelpers'
import { useDirState } from './fileExplorer/useDirState'
import { useExplorerNav } from './fileExplorer/useExplorerNav'
import { useDirLoaders } from './fileExplorer/useDirLoaders'
import { useExplorerVirtual } from './fileExplorer/useExplorerVirtual'
import { useExplorerActions } from './fileExplorer/useExplorerActions'
import { ExplorerTabs } from './fileExplorer/ExplorerTabs'
import { ExplorerHeader } from './fileExplorer/ExplorerHeader'
import { ExplorerBreadcrumbs, ExplorerFooter, ExplorerSpots } from './fileExplorer/ExplorerNavBars'
import { ExplorerDialogs } from './fileExplorer/ExplorerDialogs'
import { ExplorerDisconnected } from './fileExplorer/ExplorerDisconnected'
import { ExplorerErrorRow, ExplorerRow, type ExplorerRowCtx } from './fileExplorer/ExplorerRow'

/**
 * 侧栏文件面板：工作区 / 文件系统 两个 Tab。
 *
 * - 「工作区」= 常用位置快捷入口（home、/、/tmp、/var/log、/etc），点一下跳到该目录；
 * - 「文件系统」= 真正的远端目录树，点目录逐级下钻，顶部面包屑可回跳；
 * - 两者共用同一个 currentDir，所以从快捷入口点进去之后，面包屑继续可用。
 *
 * 侧栏是远端文件的「快捷浏览」入口；批量互传走主区双栏 FileManagerPanel（LocalPane / RemotePane）。
 * 两者的名字过滤、排序、多选等纯逻辑统一在 lib/fileList，路径/转义在 lib/remotePath，
 * 目录缓存在 lib/dirCache，数据走同一套 sftp IPC —— 只有界面形态不同，规则不各写一份。
 *
 * 本文件只做编排；hook 调用顺序即 effect 执行顺序，与拆分前保持一致：
 * 导航/会话（useExplorerNav）→ 目录加载（useDirLoaders）→ 虚拟列表 → 定位请求 → 上传状态机。
 */
export function FileExplorer({
  session,
  onBrowseSessions
}: {
  /** 当前活动会话；未连接时展示引导 */
  session: SessionUi | null
  onBrowseSessions: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const dirs = useDirState()
  const { resetDirs } = dirs
  /* 右键目标：命中某一行 → 该行；点在空白处 → 当前目录（菜单里下载/新建/上传都落在它上面） */
  const { menu, openMenu, closeMenu } = useContextMenu<RemoteFile | null>()
  const [dialog, setDialog] = useState<null | 'mkdir' | 'rename'>(null)
  const [menuTarget, setMenuTarget] = useState<RemoteFile | null>(null)
  const [pendingDelete, setPendingDelete] = useState<RemoteFile | null>(null)

  /*
   * 换会话时随导航状态一起清：确认框留着上一台的文件路径，回车就删到新主机上；
   * 右键菜单是纯 UI 状态，换会话后指向的是已经不存在的行，不关就会对着空指针操作。
   * closeMenu / resetDirs 身份稳定，本回调也稳定，不会让重置 effect 重跑。
   */
  const onSessionReset = useCallback((): void => {
    resetDirs()
    setPendingDelete(null)
    setDialog(null)
    setMenuTarget(null)
    closeMenu()
  }, [resetDirs, closeMenu])

  /*
   * 本地终端没有 SFTP：把它当成「无会话」喂给导航与加载 hook，
   * 否则 connected 的本地会话会触发 sftp.bootstrap / home，主进程只会回一串报错。
   */
  const localOnly = session ? isLocalSession(session) : false
  const remote = localOnly ? null : session

  const nav = useExplorerNav(remote, onSessionReset)
  const { tab, setTab, home, currentDir, openDirs, selected, setSelected, filter, setFilter } = nav
  const { follow, toggleFollow, toggleDir, goto, revealPath } = nav

  const version = useSftpStore((s) => s.treeVersion)
  const bumpTree = useSftpStore((s) => s.bumpTree)
  const openEditor = useSftpStore((s) => s.openEditor)
  const openingEditor = useSftpStore((s) => s.openingEditor)
  const busyPaths = useSftpStore((s) => s.busyPaths)
  const revealRequest = useSftpStore((s) => s.revealRequest)
  const clearRevealRequest = useSftpStore((s) => s.clearRevealRequest)

  const sessionId = remote?.id ?? null
  const connected = remote?.status === 'connected'
  /** 行级忙碌判定用 Set：busyPaths 通常只有 0-2 项，Set 化后每行 O(1) */
  const busySet = useMemo(() => new Set(busyPaths), [busyPaths])

  const { rows, filteredRows } = useDirLoaders({
    sessionId,
    connected,
    currentDir,
    version,
    openDirs,
    filter,
    dirs
  })
  const { loading, rootError: error, subDirs } = dirs

  const virt = useExplorerVirtual(filteredRows, setSelected)
  const { scrollRef, listRows, vrow } = virt

  useEffect(() => {
    if (!revealRequest || revealRequest.sessionId !== remote?.id) return
    revealPath(revealRequest.path)
    clearRevealRequest()
  }, [revealRequest, remote?.id, clearRevealRequest, revealPath])

  const actions = useExplorerActions({
    sessionId,
    currentDir,
    busySet,
    // 本地终端已在 remote 里被过滤；kind 缺省的旧会话按 SSH 处理，串口没有远端 shell 路径语义
    terminalReady: connected && (remote?.kind ?? 'ssh') === 'ssh',
    onMkdirDialog: () => setDialog('mkdir'),
    onRenameDialog: () => setDialog('rename'),
    onDelete: (target) => setPendingDelete(target)
  })

  if (!remote || !connected) {
    return (
      <ExplorerDisconnected
        serialOnly={session?.kind === 'serial'}
        localOnly={localOnly}
        tab={tab}
        onTabChange={setTab}
        onBrowseSessions={onBrowseSessions}
      />
    )
  }

  const rowCtx: ExplorerRowCtx = {
    listRows,
    measureElement: vrow.measureElement,
    rowEls: virt.rowEls,
    focusKeyRef: virt.focusKeyRef,
    pendingFocusRef: virt.pendingFocusRef,
    moveFocus: virt.moveFocus,
    focusRowAt: virt.focusRowAt,
    toggleDir,
    goto,
    setSelected,
    openFile: (path) => void openEditor(sessionId, path),
    requestDelete: (file) => {
      setMenuTarget(file)
      setPendingDelete(file)
    },
    openRowMenu: (e, file) => {
      setMenuTarget(file)
      openMenu(e, file)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ExplorerHeader
        sessionId={sessionId}
        sessionTitle={remote.title}
        showActions={tab !== 'transfer'}
        follow={follow}
        loading={loading}
        currentDir={currentDir}
        onToggleFollow={toggleFollow}
        onRefresh={() => bumpTree()}
        onUpload={() => void actions.openUpload()}
        onUploadFolder={() => void actions.openUploadFolder()}
        onMkdir={actions.mkdirDefault}
      />

      {/*
       * Tab 行：跟命令面板的「全部/收藏/最近」用同一套分段控件外观
       */}
      <ExplorerTabs tab={tab} onChange={setTab} />

      {/*
       * 传输记录贴在文件树旁边而不是只留全屏面板：
       * 用户最常问的是「我刚下的文件跑哪去了」，这一步不该迫使他关掉
       * 文件面板再开一个全屏面板。两者读同一份记录、共用同一套定位按钮。
       */}
      {tab === 'transfer' && <TransferTab />}

      {tab === 'fs' && <ExplorerBreadcrumbs currentDir={currentDir} onGoto={goto} />}

      {tab === 'workspace' && <ExplorerSpots home={home} currentDir={currentDir} onGoto={goto} />}

      {/*
       * 目录树：空白处右键也出菜单（目标=当前目录），这样侧栏任何位置都能直接下载整目录
       */}
      {tab === 'fs' && (
        <FileFilterBar
          value={filter}
          onChange={setFilter}
          shown={filteredRows?.length ?? 0}
          total={rows?.length}
        />
      )}
      <div
        ref={scrollRef}
        className={cn(
          // 上下留白交给虚拟器的 paddingStart/End（LIST_PAD），这里不能再加 py-1
          'scroll-thin min-h-0 flex-1 overflow-auto',
          // 传输入口占同一块版面，树留着但收起来：卸载它会连展开状态一起丢
          tab === 'transfer' && 'hidden'
        )}
        onContextMenu={(e) => {
          // 行自己会 stopPropagation，走到这里的都是空白区域
          setMenuTarget(null)
          openMenu(e, null)
        }}
      >
        {loading && rows === null ? (
          <div className="flex items-center justify-center gap-2 py-6 text-2xs text-ink-3">
            <Loader2 size={12} className="animate-spin" />
            {t('files.ui.loading')}
          </div>
        ) : error ? (
          <div className="px-3 py-4 text-2xs leading-relaxed text-ink-3">{error}</div>
        ) : filteredRows && filteredRows.length === 0 ? (
          <div className="flex flex-col items-center gap-1 px-4 py-8 text-center">
            <LayoutGrid size={18} className="text-ink-3/50" />
            <div className="text-2xs text-ink-3">
              {filter ? t('files.ui.filterNoMatch') : t('files.ui.emptyDir')}
            </div>
          </div>
        ) : (
          <div className="relative w-full" style={{ height: vrow.getTotalSize() }}>
            {vrow.getVirtualItems().map((vi) => {
              const row = listRows[vi.index]
              if (!row) return null
              const { file, depth, error: rowError } = row
              const key = rowKey(row)
              if (rowError) {
                return (
                  <ExplorerErrorRow
                    key={key}
                    index={vi.index}
                    start={vi.start}
                    depth={depth}
                    error={rowError}
                    measureElement={vrow.measureElement}
                  />
                )
              }
              const isDir = file.type === 'directory'
              const isOpen = openDirs.has(file.path)
              const isOpening =
                openingEditor?.sessionId === sessionId && openingEditor?.path === file.path
              const isBusy = busySet.has(busyPathKey(sessionId ?? '', file.path))
              return (
                <ExplorerRow
                  key={key}
                  row={row}
                  rowId={key}
                  index={vi.index}
                  start={vi.start}
                  isOpen={isOpen}
                  isSel={selected === file.path}
                  isPending={isDir && isOpen && !subDirs.has(file.path)}
                  rowLocked={isOpening || isBusy}
                  ctx={rowCtx}
                />
              )
            })}
          </div>
        )}
      </div>

      <ExplorerFooter currentDir={currentDir} hidden={tab === 'transfer'} onGoto={goto} />

      {/*
       * 右键菜单：行 → 该文件/目录；空白 → 当前目录
       */}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={actions.menuItems(menu.target)}
          onClose={closeMenu}
        />
      )}

      <ExplorerDialogs
        dialog={dialog}
        menuTarget={menuTarget}
        pendingDelete={pendingDelete}
        onCancelPrompt={() => setDialog(null)}
        onConfirmPrompt={(value) => {
          const kind = dialog
          setDialog(null)
          if (kind === 'rename' && menuTarget) {
            void actions.renameTo(menuTarget, value)
          } else if (kind === 'mkdir') {
            // 同理：文件行要落到它自己的父目录，不能落到 currentDir
            const parent = targetDir(menuTarget, currentDir)
            if (parent) void actions.mkdirAt(parent, value)
          }
        }}
        onCancelDelete={() => setPendingDelete(null)}
        onConfirmDelete={() => {
          const target = pendingDelete
          setPendingDelete(null)
          if (target) void actions.removeAt(target)
        }}
      />

      {/*
       * 上传目标目录（选完目录才弹本地文件选择框）
       */}
      <UploadTargetDialog {...actions.uploadDialogProps} />
    </div>
  )
}
