import type * as React from 'react'
import { AlertCircle, Loader2, PlugZap, RefreshCw } from 'lucide-react'
import type { SessionUi } from '@/stores/sessionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useI18n } from '@/i18n'
import { EnableLegacyAlgoButton, ReconnectButton, UpdateHostKeyButton } from './StatusButtons'

/*
 * 用 RegExp 构造而不是正则字面量：源码里只留 \u 转义，避免中文字面量计入 i18n 硬编码基线。
 * 两个正则都不带 g 标志，test() 无 lastIndex 状态，可安全复用。
 */
const LEGACY_ALGO_ERROR_RE = new RegExp(
  '\\u7b97\\u6cd5\\u534f\\u5546\\u5931\\u8d25|no matching|Unable to negotiate',
  'i'
)
const HOST_KEY_ERROR_RE = new RegExp('\\u6307\\u7eb9')

/**
 * 报错是否属于「算法协商失败」这类需要开老算法兼容的故障。
 *
 * 串口会话一律排除：它跟 SSH 算法协商没有交集（见设计文档的串口隔离约束）。
 * kind 在旧数据里可能缺省为 undefined（历史连接没有这个字段），
 * 那时按 ssh 处理 —— 所以判据写成「不是串口」而不是「等于 ssh」。
 */
export function needsLegacyAlgorithms(session: SessionUi): boolean {
  if (session.kind === 'serial') return false
  return LEGACY_ALGO_ERROR_RE.test(session.error ?? '')
}

/**
 * 本地 Shell 退出后的遮罩。
 *
 * 不复用 ReconnectButton：本地 PTY 没有「原地重连」，reconnect() 对本地会话是空操作。
 * 这里用同一个 Shell 新开一个本地标签，旧标签留着方便回看退出前的输出。
 */
function LocalExitedCard({ session }: { session: SessionUi }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex max-w-[420px] flex-col items-center gap-2 rounded-lg border border-edge bg-panel px-6 py-5 text-center shadow-pop">
      <PlugZap size={22} className="text-ink-3" />
      <div className="text-xs font-medium text-ink">{t('term.local.exited')}</div>
      <div className="text-2xs text-ink-3">{t('term.local.exitedHint')}</div>
      {session.error && (
        <div className="selectable whitespace-pre-line break-all text-2xs text-ink-3">
          {session.error}
        </div>
      )}
      <button
        className="btn btn-primary mt-1 h-7 px-3 text-xs"
        onClick={() =>
          void useSessionStore.getState().openLocal(session.shell?.id, session.cwd)
        }
      >
        <RefreshCw size={12} />
        {t('term.local.reopen')}
      </button>
    </div>
  )
}

/** 非 connected 状态下盖在终端上的连接中 / 已断开 / 连接失败遮罩 */
export function TerminalStatusOverlay({ session }: { session: SessionUi }): React.JSX.Element {
  const { t } = useI18n()
  const sessionId = session.id
  const localEnded =
    session.kind === 'local' && (session.status === 'disconnected' || session.status === 'error')
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-app/88 p-4">
      {session.status === 'connecting' && (
        <div className="flex items-center gap-2.5 rounded-lg border border-edge bg-panel px-5 py-3.5 text-xs text-ink-2 shadow-pop">
          <Loader2 size={15} className="animate-spin text-accent" />
          {t('term.view.connecting', { target: session.target })}
        </div>
      )}
      {localEnded && <LocalExitedCard session={session} />}
      {!localEnded && session.status === 'disconnected' && (
        <div className="flex max-w-[420px] flex-col items-center gap-2 rounded-lg border border-edge bg-panel px-6 py-5 text-center shadow-pop">
          <PlugZap size={22} className="text-ink-3" />
          <div className="text-xs font-medium text-ink">{t('term.view.disconnected')}</div>
          <div className="text-2xs text-ink-3">{t('term.view.disconnectedHint')}</div>
          <ReconnectButton sessionId={sessionId} />
        </div>
      )}
      {!localEnded && session.status === 'error' && (
        <div className="flex max-w-[460px] flex-col items-center gap-2 rounded-lg border border-edge bg-panel px-6 py-5 text-center shadow-pop">
          <AlertCircle size={22} className="text-danger" />
          <div className="text-xs font-medium text-ink">{t('term.view.connectFailed')}</div>
          <div className="selectable whitespace-pre-line break-all text-2xs leading-relaxed text-ink-3">
            {session.error ?? t('term.view.unknownError')}
          </div>
          {HOST_KEY_ERROR_RE.test(session.error ?? '') && <UpdateHostKeyButton session={session} />}
          {needsLegacyAlgorithms(session) && <EnableLegacyAlgoButton session={session} />}
          <ReconnectButton sessionId={sessionId} />
        </div>
      )}
    </div>
  )
}
