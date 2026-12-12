import type * as React from 'react'
import { Columns2, Download, FileText, FolderOpen, FolderTree, Rows2, XCircle } from 'lucide-react'
import type { SessionUi } from '@/stores/sessionStore'
import { terminalRegistry, useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useContextMenu, type MenuEntry } from '@/components/ui'
import { call } from '@/lib/ipc'
import { useToastStore } from '@/stores/toastStore'
import { useSplitStore } from '@/stores/splitStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useLayoutStore } from '@/stores/layoutStore'
import { MAX_PANES, countLeaves, leafIds } from '@/lib/paneTree'
import { decideRightClickAction, extractTerminalBuffer } from '@/lib/terminalUx'
import { useTrzszOf } from '@/stores/trzszStore'
import { useI18n } from '@/i18n'
import { selectionAsRemotePath } from '@shared/remotePathSelection'
import { startTrzszUpload } from './useTerminalDrop'
import { canMultiShell, hasRemoteShell, isLocalSession, isSshSession } from '@/stores/session/selectors'

interface TerminalMenuOptions {
  session: SessionUi
  requestPaste: (raw: string) => void
  openSearch: () => void
}

/**
 * 终端右键菜单：复制/路径动作/粘贴/全选/trzsz/分屏/查找/导出/清屏，
 * 以及「右键直接复制或粘贴」的分流。
 */
export function useTerminalMenu({ session, requestPaste, openSearch }: TerminalMenuOptions): {
  menu: { x: number; y: number; target: 'context' } | null
  closeMenu: () => void
  menuItems: MenuEntry[]
  handleContextMenu: (e: React.MouseEvent<HTMLDivElement>) => void
} {
  const sessionId = session.id
  const { t } = useI18n()
  const { menu, openMenu, closeMenu } = useContextMenu<'context'>()
  const trzsz = useTrzszOf(sessionId)

  /* ---------- 分屏：终端右键入口 ---------- */
  /*
   * 分屏原先只有标签栏右键一个入口。标签栏本身只有 44px 高、还横向滚动，
   * 鼠标要精准落在某一条标签的几十像素上才点得到；而想分屏时视线和鼠标
   * 其实都在终端里。这里再挂一份，两个入口共用同一条 splitStore 链路，
   * 不新增任何状态。
   *
   * 判据与 TabBar 保持一致：已连接 + 能多 Shell + 未超 MAX_PANES。
   * 串口独占，本地可以多开，SSH 也可以。
   */
  const splitTrees = useSplitStore((s) => s.trees)
  const splitPane = useSplitStore((s) => s.splitPane)
  const closePane = useSplitStore((s) => s.closePane)
  /** 本会话所属标签的 id；独立标签就是自己 */
  const paneOwner = ((): string => {
    for (const [ownerId, node] of Object.entries(splitTrees)) {
      if (leafIds(node).includes(sessionId)) return ownerId
    }
    return sessionId
  })()
  const paneTotal = splitTrees[paneOwner] ? countLeaves(splitTrees[paneOwner]) : 1
  const canSplit =
    session.status === 'connected' && canMultiShell(session) && paneTotal < MAX_PANES

  /* ---------- 右键菜单 ---------- */
  /*
   * 路径动作（打开编辑器/定位文件树/下载）只对 SSH 有意义：
   * 本地终端没有远端 shell、串口也不支持文件操作。
   */
  const selectionPath =
    hasRemoteShell(session) && session.status === 'connected'
      ? selectionAsRemotePath(terminalRegistry.get(sessionId)?.term.getSelection() ?? '')
      : null
  /*
   * trzsz：只对 SSH 有意义，串口和本地都没有远端接收方
   */
  const canTrzsz = isSshSession(session) && session.status === 'connected'
  /*
   * 本地终端的起始目录：主进程回报的绝对路径。Shell 退出后目录依然有意义，不卡 status。
   * 主进程会再校验目录是否还在，失败原因经 call() 统一 toast。
   */
  const localCwd = isLocalSession(session) ? session.cwd : undefined
  const menuItems: MenuEntry[] = [
    {
      label: t('term.view.menu.copy'),
      onClick: () => {
        const entry = terminalRegistry.get(sessionId)
        const selection = entry?.term.getSelection()
        if (selection) void call(window.api.clip.write(selection), { silent: true })
      }
    },
    ...(selectionPath
      ? [
          {
            label: t('term.view.menu.openPathEditor'),
            icon: <FileText size={12} />,
            separatorBefore: true,
            onClick: () => void useSftpStore.getState().openEditor(sessionId, selectionPath)
          } as MenuEntry,
          {
            label: t('term.view.menu.revealPath'),
            icon: <FolderTree size={12} />,
            onClick: () => {
              useSessionStore.getState().setActive(sessionId)
              useSftpStore.getState().revealInFiles(sessionId, selectionPath)
              useLayoutStore.getState().setActivityView('files')
            }
          } as MenuEntry,
          {
            label: t('term.view.menu.downloadPath'),
            icon: <Download size={12} />,
            onClick: () => void useSftpStore.getState().downloadTo(sessionId, [selectionPath])
          } as MenuEntry
        ]
      : []),
    {
      label: t('term.view.menu.paste'),
      onClick: () => {
        void call(window.api.clip.read(), { silent: true }).then((text) => {
          if (text) requestPaste(text)
        })
      }
    },
    {
      label: t('term.view.menu.selectAll'),
      onClick: () => terminalRegistry.get(sessionId)?.term.selectAll()
    },
    ...(localCwd
      ? [
          {
            label: t('term.local.openCwd'),
            icon: <FolderOpen size={12} />,
            separatorBefore: true,
            onClick: () => {
              void call(window.api.transfer.openDir(localCwd), {
                errorTitle: t('term.local.openCwdFailed')
              })
            }
          } as MenuEntry
        ]
      : []),
    /*
     * 发送文件：trzsz 的本地发起方向。
     *
     * 与 ZMODEM 相反 —— zmodem 永远由远端 sz/rz 发起，这边被动响应；
     * trzsz 支持本地主动推（先给远端发 Ctrl-C 再发 trz 把它拉进接收态），
     * 所以需要这个入口。串口和本地会话都不支持。
     */
    ...(canTrzsz
      ? [
          {
            label: t('term.view.menu.sendFile'),
            separatorBefore: true,
            onClick: () => startTrzszUpload(sessionId, t('term.view.trzszUploadFailed'))
          } as MenuEntry
        ]
      : []),
    ...(trzsz?.active
      ? [
          {
            label: t('term.view.menu.cancelTransfer'),
            danger: true,
            onClick: () => {
              void call(window.api.trzsz.cancel(sessionId), {
                errorTitle: t('term.view.trzszCancelFailed')
              })
            }
          } as MenuEntry
        ]
      : []),
    /*
     * 分屏入口。与标签栏右键指向同一组动作：
     *   splitPane(sessionId, dir) 内部会 openTerminal 复用同一条 SSH 连接开新 shell，
     *   再把当前格 replaceLeaf 成 split 节点 —— 所以在这里点「向下分屏」，
     *   当前这块会变成「上半 + 下半」，新格在下半。
     *
     * 「关闭此分屏」只在真的分了屏时才出现：单格时 closePane 等价于关标签，
     * 而终端右键菜单里多一个「关掉整个终端」既危险又多余（标签上有 ×）。
     */
    {
      label: t('term.view.menu.splitRight'),
      icon: <Columns2 size={12} />,
      separatorBefore: true,
      disabled: !canSplit,
      onClick: () => splitPane(sessionId, 'row')
    },
    {
      label: t('term.view.menu.splitDown'),
      icon: <Rows2 size={12} />,
      disabled: !canSplit,
      onClick: () => splitPane(sessionId, 'col')
    },
    ...(paneTotal > 1
      ? [
          {
            label: t('term.view.menu.closePane'),
            icon: <XCircle size={12} />,
            onClick: () => closePane(sessionId)
          } as MenuEntry
        ]
      : []),
    {
      label: t('editor.find'),
      separatorBefore: true,
      onClick: () => openSearch()
    },
    {
      label: t('terminal.exportBuffer'),
      onClick: () => {
        const entry = terminalRegistry.get(sessionId)
        if (!entry) return
        const text = extractTerminalBuffer(entry.term)
        if (!text) {
          useToastStore.getState().push({
            kind: 'info',
            title: t('terminal.exportBuffer.empty')
          })
          return
        }
        const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
        const base = session.connectionName || session.target || 'terminal'
        void call(window.api.session.exportBuffer(`${base}-${stamp}.txt`, text), {
          errorTitle: t('terminal.exportBuffer.error')
        }).then((res) => {
          if (res && !res.canceled) {
            useToastStore.getState().push({
              kind: 'success',
              title: t('terminal.exportBuffer.done'),
              detail: res.path
            })
          }
        })
      }
    },
    { label: t('term.view.menu.clear'), onClick: () => terminalRegistry.get(sessionId)?.term.clear() },
    {
      label: t('term.view.menu.reset'),
      onClick: () => {
        const entry = terminalRegistry.get(sessionId)
        // 本地 xterm 可能残留备用屏 / 滚动区 / 隐藏光标（远端程序被中断时没来得及复原）
        entry?.term.reset()
        /*
         * 远端 TTY 卡在 -echo 时输入不回显、回车不换行，只能让远端自己复原。
         * 先发 Ctrl+U 清掉看不见的半行输入，免得拼到 stty 前面。
         * 只对 SSH 发：串口对端可能是 U-Boot / 非 POSIX 环境，本地终端可能是 cmd/pwsh。
         */
        if (isSshSession(session) && session.status === 'connected') {
          void window.api.session.write(sessionId, '\x15stty sane\r')
        }
        entry?.term.focus()
      }
    }
  ]

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>): void => {
    const entry = terminalRegistry.get(sessionId)
    const action = decideRightClickAction(
      useSettingsStore.getState().settings.terminal.rightClickPaste === true,
      e.shiftKey,
      Boolean(entry?.term.hasSelection())
    )
    if (action === 'menu') {
      openMenu(e, 'context')
      return
    }
    e.preventDefault()
    if (action === 'copy') {
      const selection = entry?.term.getSelection()
      if (selection) void call(window.api.clip.write(selection), { silent: true })
    } else {
      void call(window.api.clip.read(), { silent: true }).then((text) => {
        if (text) requestPaste(text)
      })
    }
  }

  return { menu, closeMenu, menuItems, handleContextMenu }
}
