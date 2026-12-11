import type * as React from 'react'
import type { DragEvent, MouseEvent as ReactMouseEvent } from 'react'
import { Loader2, RefreshCw, Usb, X } from 'lucide-react'
import type { ReconnectEvent } from '@shared/types'
import type { SessionUi } from '@/stores/sessionStore'
import { cn } from '@/lib/utils'
import { StatusDot, STATUS_TONE } from '@/components/ui'
import { isImeComposing } from '@/lib/ime'
import { useI18n } from '@/i18n'
import type { TabRename } from './useTabRename'

export interface SessionTabProps {
  session: SessionUi
  isActive: boolean
  /** 该标签的自动重连进度（有就说明正在自动恢复） */
  reconnecting: ReconnectEvent | undefined
  color: string | undefined
  unread: boolean
  flashing: boolean
  /** 拖拽悬停在本标签上（且不是被拖的那个） */
  dropHighlight: boolean
  multiPane: boolean
  rename: TabRename
  onDragStart: (e: DragEvent<HTMLDivElement>) => void
  onDragOver: (e: DragEvent<HTMLDivElement>) => void
  onDragLeave: () => void
  onDrop: (e: DragEvent<HTMLDivElement>) => void
  onDragEnd: () => void
  onActivate: () => void
  onContextMenu: (e: ReactMouseEvent<HTMLDivElement>) => void
  onReconnect: () => void
  onClose: () => void
}

/** 标签条里的单个会话标签（满高外壳 + 内层 h-7 卡片） */
export function SessionTab({
  session: s,
  isActive,
  reconnecting: rc,
  color,
  unread,
  flashing,
  dropHighlight,
  multiPane,
  rename,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onActivate,
  onContextMenu,
  onReconnect,
  onClose
}: SessionTabProps): React.JSX.Element {
  const { t } = useI18n()
  const editing = rename.editingId === s.id
  return (
    <div
      data-tab-id={s.id}
      draggable={!editing}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className="no-drag group relative flex h-full min-w-[136px] max-w-[220px] shrink-0 cursor-default select-none items-center px-0.5 py-1"
      onMouseDown={(e) => {
        if (e.button === 0) onActivate()
      }}
      onDoubleClick={() => rename.startRename(s.id, s.title)}
      onContextMenu={onContextMenu}
      onAuxClick={(e) => {
        if (e.button !== 1) return
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }}
      title={editing ? undefined : s.target}
    >
      <div
        className={cn(
          'relative flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors duration-fast',
          isActive
            ? 'border-edge bg-app font-medium text-ink shadow-card'
            : 'border-transparent bg-transparent text-ink-3 hover:bg-hover/80 hover:text-ink-2',
          dropHighlight && 'bg-hover',
          // 闪一下：品牌色底光 0.6s 内淡出，非激活标签也看得见
          flashing && 'animate-flash-ok'
        )}
      >
      {isActive && (
        <span
          className={cn('h-3.5 w-0.5 shrink-0 rounded-full', !color && 'bg-brand')}
          style={color ? { background: color } : undefined}
        />
      )}

      <StatusDot tone={STATUS_TONE[s.status]} pulse={s.status === 'connecting'} />

      {s.kind === 'serial' && <Usb size={11} className="shrink-0 text-ink-3" />}

      {editing ? (
        <input
          autoFocus
          value={rename.editText}
          onChange={(e) => rename.setEditText(e.target.value)}
          onBlur={rename.commitRename}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === 'Enter') rename.commitRename()
            if (e.key === 'Escape') rename.cancelRename()
          }}
          className="h-5 min-w-0 flex-1 rounded-sm border border-accent/60 bg-app px-1 text-xs text-ink outline-hidden"
        />
      ) : (
        <span className="min-w-0 flex-1 truncate">{s.title}</span>
      )}

      {/**
       * 后台标签的未读圆点：静态实心点，不做脉冲动画 —— 十几个标签同时跳会一直触发合成。
       * 只在标签非激活时出现，切回即被 setActive 清掉。
       */}
      {!isActive && unread && (
        <span
          title={t('tab.unread')}
          aria-label={t('tab.unread')}
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent"
        />
      )}

      {/*
        * 自动重连进行中：显示脉冲点而不是重连按钮，
        * 让用户知道「正在自己恢复，别急着手动点」。
        */}
      {rc && (s.status === 'disconnected' || s.status === 'error') ? (
        <span
          className={cn(
            'flex h-4 shrink-0 items-center justify-center',
            isActive ? 'text-warning' : 'text-ink-3'
          )}
          title={rc.message}
        >
          <Loader2 size={11} className="animate-spin" />
        </span>
      ) : (
        (s.status === 'disconnected' || s.status === 'error') && (
          <button
            className={cn(
              'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm transition-colors duration-fast',
              isActive ? 'text-warning hover:bg-hover' : 'text-ink-3 hover:bg-hover hover:text-ink'
            )}
            title={t('common.tab.reconnect')}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              onReconnect()
            }}
          >
            <RefreshCw size={11} />
          </button>
        )
      )}

      <button
        className={cn(
          'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm transition-[color,background-color,opacity] duration-fast',
          isActive
            ? 'text-ink-3 hover:bg-hover hover:text-ink'
            : /*
               * 未激活标签的关闭按钮常驻会把整条标签栏点亮成一排 ×。
               * 靠透明度淡入而不是挂载/卸载：hover 穿进穿出时不会闪，
               * 也保留了 focus-visible 路径（键盘用户不需要 hover 也能看到它）。
               * 只用 opacity，不用 transform —— TabBar 有几何禁令（见 TabBar 文件头注释）。
               */
              'text-ink-3 opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100'
        )}
        title={multiPane ? t('common.tab.closePane') : t('common.tab.closeTab')}
        onClick={(e) => {
          e.stopPropagation()
          /*
           * 走 closePane 而不是 sessionStore.close：
           * 有分屏时它只摘掉这一格把树收缩，标签整体还在；
           * 没分屏时它内部就是 close(id)，语义完全一致。
           */
          onClose()
        }}
      >
        <X size={12} />
      </button>
      </div>
    </div>
  )
}
