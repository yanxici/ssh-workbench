import { Copy, Pencil, Play, Square, Trash2 } from 'lucide-react'
import type { TunnelConfig, TunnelRuntimeInfo } from '@shared/types'
import { needsLanGrant } from '@shared/bindHost'
import type { MenuEntry } from '@/components/ui'
import { useTunnelStore } from '@/stores/tunnelStore'
import { isTunnelRunning, type TunnelTr } from './helpers'

/** 已保存隧道的右键菜单：启停 / 编辑 / 复制 / 删除 */
export function buildTunnelMenuItems(
  t: TunnelConfig,
  runtime: TunnelRuntimeInfo | undefined,
  tr: TunnelTr,
  onEdit: (t: TunnelConfig) => void,
  onDelete: (t: TunnelConfig) => void
): MenuEntry[] {
  const running = isTunnelRunning(runtime)
  return [
    running
      ? {
          label: tr('panel.tunnel.actionStop'),
          icon: <Square size={12} />,
          onClick: () => void useTunnelStore.getState().stop(t.id)
        }
      : {
          label: tr('panel.tunnel.actionStart'),
          icon: <Play size={12} />,
          onClick: () => void useTunnelStore.getState().start(t.id)
        },
    {
      label: tr('panel.tunnel.actionEdit'),
      icon: <Pencil size={12} />,
      onClick: () => onEdit(t)
    },
    {
      label: tr('panel.tunnel.actionDuplicate'),
      icon: <Copy size={12} />,
      onClick: () =>
        void useTunnelStore.getState().save({
          name: tr('panel.tunnel.copySuffix', { name: t.name }),
          type: t.type,
          bindHost: t.bindHost,
          bindPort: t.bindPort,
          targetHost: t.targetHost,
          targetPort: t.targetPort,
          connectionId: t.connectionId,
          remark: t.remark,
          /*
           * 必须透传 allowLan。
           * 复制一条监听 0.0.0.0 的隧道时，原配置可能因为 allowLan=false
           * 而本来就不该存在（存量的老配置），但既然它已经在用，
           * 副本也应当按同一授权保存；否则复制动作会被后端拒绝。
           */
          allowLan: t.allowLan ?? needsLanGrant(t.bindHost)
        })
    },
    {
      label: tr('panel.tunnel.actionDelete'),
      icon: <Trash2 size={12} />,
      danger: true,
      separatorBefore: true,
      onClick: () => onDelete(t)
    }
  ]
}
