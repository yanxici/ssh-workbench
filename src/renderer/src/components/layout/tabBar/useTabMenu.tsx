import {
  BellOff,
  BellRing,
  CircleSlash2,
  Columns2,
  Pencil,
  RefreshCw,
  Rows2,
  SquarePlus,
  XCircle
} from 'lucide-react'
import type { MenuEntry } from '@/components/ui'
import type { SessionUi } from '@/stores/sessionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSplitStore } from '@/stores/splitStore'
import { toggleMuteConnection } from '@/lib/taskNotify'
import { isMuted, normalizeNotifyPrefs } from '@/lib/notifyPlan'
import { MAX_PANES } from '@/lib/paneTree'
import { useI18n } from '@/i18n'
import { ownerOfPane, paneCountOf } from './constants'
import { canMultiShell, hasRemoteShell } from '@/stores/session/selectors'

/**
 * 标签右键菜单的条目构造器。
 *
 * 菜单本体用 ui 的 ContextMenu（自带 portal 挂 body，脱离标题栏的 drag-region），
 * 这里只负责按会话状态拼出条目。
 */
export function useTabMenu({
  sessionById,
  tabCount,
  startRename
}: {
  sessionById: Map<string, SessionUi>
  tabCount: number
  startRename: (id: string, current: string) => void
}): (id: string) => MenuEntry[] {
  const { t } = useI18n()
  const reconnect = useSessionStore((s) => s.reconnect)
  const openTerminal = useSessionStore((s) => s.openTerminal)
  /*
   * 静音按**连接**记，不按会话记。
   *
   * 用户在"这台设备又在刷日志"的时刻点静音，意图是"这台机器别烦我"，
   * 而会话 id 每次启动都会变（重连也会换），按会话记等于下次启动就失效。
   * 代价是同一连接开多个标签会一起静音 —— 这恰好也是用户期望的。
   */
  const notifyPrefs = normalizeNotifyPrefs(useSettingsStore((s) => s.settings.taskNotify))
  const muted = (connectionId?: string): boolean => isMuted(notifyPrefs.mutedConnectionIds, connectionId)

  const trees = useSplitStore((s) => s.trees)
  const splitPane = useSplitStore((s) => s.splitPane)
  const closePane = useSplitStore((s) => s.closePane)
  const closeOtherTabsOf = useSplitStore((s) => s.closeOtherTabs)
  const paneCount = (id: string): number => paneCountOf(trees, id)
  const ownerOf = (id: string): string => ownerOfPane(trees, id)

  return (id: string): MenuEntry[] => {
    const s = sessionById.get(id)
    const canReconnect = s && (s.status === 'disconnected' || s.status === 'error')
    const connId = s?.connectionId
    /*
     * 新建终端与分屏：SSH 复用连接，本地再起 PTY；串口独占不行。
     */
    const canOpen = s && s.status === 'connected' && canMultiShell(s)
    const canSplit = s && s.status === 'connected' && canMultiShell(s) && paneCount(ownerOf(id)) < MAX_PANES
    /*
     * 静音只对远程会话（SSH）有意义，本地终端不涉及通知
     */
    const showMute = s && hasRemoteShell(s)

    return [
      ...(canReconnect
        ? [
            {
              label: t('common.tab.reconnect'),
              icon: <RefreshCw size={12} />,
              onClick: () => reconnect(id)
            }
          ]
        : []),
      {
        label: t('common.tab.openTerminal'),
        icon: <SquarePlus size={12} />,
        disabled: !canOpen,
        onClick: () => openTerminal(id)
      },
      {
        label: t('common.tab.rename'),
        icon: <Pencil size={12} />,
        onClick: () => {
          if (s) startRename(id, s.title)
        }
      },
      /*
       * 文案随状态切换，不用勾选态：MenuEntry 没有 checked 字段，而
       * 「本连接不弹通知」/「恢复本连接通知」两句本身就说明了当前状态，
       * 比一个需要眼睛去对齐的小方框更快读懂。
       */
      ...(showMute
        ? [
            {
              label: muted(connId) ? t('common.tab.unmuteConn') : t('common.tab.muteConn'),
              icon: muted(connId) ? <BellRing size={12} /> : <BellOff size={12} />,
              disabled: !connId || !notifyPrefs.enabled,
              onClick: () => {
                if (!connId) return
                toggleMuteConnection(connId, !muted(connId))
              }
            }
          ]
        : []),
      /*
       * 分屏入口放在标签右键里，不做「把标签拖到边缘」。
       * 拖拽已经有「调整标签顺序」这一层含义，再加落点分屏要在
       * 拖拽悬停时判断落在左/右/上/下哪个 1/4 区，误触率很高；
       * 右键两步点到，行为可预期。
       */
      {
        label: t('common.tab.splitRight'),
        icon: <Columns2 size={12} />,
        disabled: !canSplit,
        onClick: () => splitPane(id, 'row')
      },
      {
        label: t('common.tab.splitDown'),
        icon: <Rows2 size={12} />,
        disabled: !canSplit,
        onClick: () => splitPane(id, 'col')
      },
      /*
       * 「关闭」按分屏状态分两种语义：
       *   有分屏时 = 只关这一格（标签留着，剩下几格还能用）；
       *   没分屏时 = 关标签。
       * 不用两个菜单项 —— 用户看到的那块只有一个「x」，语义跟着它走最自然。
       */
      {
        label: paneCount(ownerOf(id)) > 1 ? t('common.tab.closePane') : t('common.tab.close'),
        icon: <XCircle size={12} />,
        onClick: () => closePane(id)
      },
      {
        label: t('common.tab.closeOthers'),
        icon: <CircleSlash2 size={12} />,
        disabled: paneCount(ownerOf(id)) < 1 || tabCount <= 1,
        onClick: () => closeOtherTabsOf(ownerOf(id))
      }
    ]
  }
}
