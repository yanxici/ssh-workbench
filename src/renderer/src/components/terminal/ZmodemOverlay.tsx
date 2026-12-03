import type * as React from 'react'
/**
 * ZMODEM 传输交互：
 * - 主进程检测到远端 sz/rz 后推来确认请求，用户同意才接管字节流
 * - 传输中显示进度，并提供「中断」出口（进度面板按钮 / Esc），
 *   卡住时用户不必再等它自己超时
 * - 完成后短暂停留再自动消失
 *
 * 协议与落盘都在主进程，组件只消费状态事件并回传确认/中止。
 */

import { useEffect, useState } from 'react'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  FolderOpen,
  Loader2,
  XCircle
} from 'lucide-react'
import type { ZmodemConfirmEvent, ZmodemStateEvent } from '@shared/types'
import { useI18n, type I18nKey } from '@/i18n'
import { terminalRegistry, useSessionStore } from '@/stores/sessionStore'
import { hasOpenOverlay, overlayDepth, useOverlayEscape } from '@/lib/overlayKeys'
import {
  clearZmodemConfirm,
  getZmodemState,
  watchZmodem,
  watchZmodemConfirm
} from '@/lib/zmodemState'

export function ZmodemOverlay({
  allowEscAbort = true
}: {
  allowEscAbort?: boolean
} = {}): React.JSX.Element | null {
  const { t } = useI18n()
  const sessions = useSessionStore((s) => s.sessions)
  const activeId = useSessionStore((s) => s.activeId)

  const [progress, setProgress] = useState<ZmodemStateEvent | null>(null)
  const [pending, setPending] = useState<ZmodemConfirmEvent | null>(null)
  const [skipExisting, setSkipExisting] = useState(true)

  // 确认请求由 App 统一入队；这里只负责把队首变成模态弹窗。
  useEffect(
    () =>
      watchZmodemConfirm((event) => {
        setPending((prev) => prev ?? event)
      }),
    []
  )

  // 只监听当前活动会话的进度；挂载/切回时先取一次快照。
  useEffect(() => {
    if (!activeId) {
      setProgress(null)
      return
    }
    setProgress(getZmodemState(activeId))
    return watchZmodem(activeId, (state) => setProgress(state))
  }, [activeId])

  // 完成/失败/取消后自动收起（保留错误信息久一点，取消的最快收起）
  useEffect(() => {
    if (!progress) return
    const { phase } = progress
    if (phase !== 'done' && phase !== 'error' && phase !== 'canceled') return
    const timer = setTimeout(
      () => setProgress(null),
      phase === 'error' ? 6000 : phase === 'canceled' ? 1800 : 2500
    )
    return () => clearTimeout(timer)
  }, [progress])

  const canAbort =
    !!progress && (progress.phase === 'active' || progress.phase === 'detected')

  const cancelPending = (): void => {
    const request = pending
    setPending(null)
    if (request) {
      clearZmodemConfirm(request.requestId)
      void window.api.zmodem.confirm(request.requestId, false)
    }
    if (activeId && overlayDepth() <= 1) terminalRegistry.get(activeId)?.term.focus()
  }
  useOverlayEscape(Boolean(pending), cancelPending)

  /*
   * 角落里的进度条不是模态：没有弹窗时要能按 Esc 中断卡死的传输，
   * 但别人开着弹窗时绝不能响应。
   */
  useEffect(() => {
    if (pending || !canAbort || !activeId || !allowEscAbort) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (e.isComposing || e.keyCode === 229) return
      if (hasOpenOverlay()) return
      e.preventDefault()
      e.stopPropagation()
      void window.api.zmodem.abort(activeId)
      setProgress(null)
      terminalRegistry.get(activeId)?.term.focus()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [canAbort, activeId, pending, allowEscAbort])

  /*
   * 来源会话关掉/掉线后确认弹窗必须自己作废，否则队首永远不兑现，
   * 后续所有会话的 ZMODEM 都会被「已有一个待确认」挡住。
   */
  useEffect(() => {
    if (!pending) return
    const source = sessions.find((s) => s.id === pending.sessionId)
    const alive = Boolean(source) && source!.status !== 'disconnected' && source!.status !== 'error'
    if (alive) return
    setPending(null)
    clearZmodemConfirm(pending.requestId)
    void window.api.zmodem.confirm(pending.requestId, false)
  }, [pending, sessions])

  useEffect(() => {
    if (!pending) return
    return watchZmodem(pending.sessionId, (state) => {
      if (!state || (state.phase !== 'error' && state.phase !== 'canceled')) return
      setPending(null)
      clearZmodemConfirm(pending.requestId)
    })
  }, [pending])

  const activeSession = sessions.find((s) => s.id === activeId) ?? null

  /* ---------------- 确认弹窗 ---------------- */
  if (pending) {
    const receiving = pending.direction === 'receive'
    const source = sessions.find((s) => s.id === pending.sessionId)
    const confirmSessionName =
      (source ? source.title || source.host : '') ||
      (activeSession ? activeSession.title || activeSession.host : '')
    const answer = (ok: boolean): void => {
      setPending(null)
      clearZmodemConfirm(pending.requestId)
      void window.api.zmodem.confirm(
        pending.requestId,
        ok,
        receiving ? skipExisting : undefined
      )
      if (!ok && activeId && overlayDepth() <= 1) terminalRegistry.get(activeId)?.term.focus()
    }
    return (
      <div
        className="modal-overlay items-center pt-0"
        style={{ zIndex: 60 }}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) answer(false)
        }}
      >
        <div className="modal max-w-sm">
          <div className="modal-header">
            <div className="modal-title">
              {receiving ? t('zmodem.title.receive') : t('zmodem.title.send')}
            </div>
          </div>
          <div className="modal-body space-y-2 text-xs leading-relaxed text-ink-2">
            <div className="flex items-center gap-2 text-ink-1">
              {receiving ? <ArrowDownToLine size={15} /> : <ArrowUpFromLine size={15} />}
              <span>
                {receiving ? t('zmodem.prompt.receive') : t('zmodem.prompt.send')}
              </span>
            </div>
            {confirmSessionName && (
              <div className="text-ink-3">{t('zmodem.session', { name: confirmSessionName })}</div>
            )}
            <div className="text-ink-3">
              {receiving ? t('zmodem.hint.receive') : t('zmodem.hint.send')}
            </div>
            {receiving && (
              <label className="flex cursor-pointer select-none items-center gap-2 pt-0.5 text-ink-1">
                <input
                  type="checkbox"
                  className="accent-accent"
                  checked={skipExisting}
                  onChange={(e) => setSkipExisting(e.target.checked)}
                />
                <span>{t('zmodem.skipExisting')}</span>
              </label>
            )}
          </div>
          <div className="modal-footer">
            <button className="btn" onClick={() => answer(false)}>
              {t('zmodem.cancel')}
            </button>
            <button className="btn-primary" onClick={() => answer(true)} autoFocus>
              {receiving ? t('zmodem.accept.receive') : t('zmodem.accept.send')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  /* ---------------- 进度条 ---------------- */
  if (!progress) return null

  const total = progress.bytesTotal
  const pct =
    total > 0
      ? Math.min(100, Math.round((progress.bytesDone / total) * 100))
      : progress.phase === 'done'
        ? 100
        : 0
  const receiving = progress.direction === 'receive'

  const icon =
    progress.phase === 'done' ? (
      <CheckCircle2 size={14} className="text-emerald-400" />
    ) : progress.phase === 'error' ? (
      <XCircle size={14} className="text-danger" />
    ) : progress.phase === 'canceled' ? (
      <XCircle size={14} className="text-ink-3" />
    ) : progress.phase === 'detected' ? (
      receiving ? (
        <ArrowDownToLine size={14} />
      ) : (
        <ArrowUpFromLine size={14} />
      )
    ) : (
      <Loader2 size={14} className="animate-spin" />
    )

  const message = progress.messageKey
    ? t(progress.messageKey as I18nKey)
    : progress.message
  const label =
    progress.phase === 'detected'
      ? t('term.zmodem.waitConfirm')
      : progress.phase === 'done'
        ? message || t('term.zmodem.done')
        : progress.phase === 'error'
          ? message || t('term.zmodem.failed')
          : progress.phase === 'canceled'
            ? message || t('term.zmodem.canceled')
            : receiving
              ? t('term.zmodem.receiving')
              : t('term.zmodem.sending')

  const abort = (): void => {
    if (activeId) void window.api.zmodem.abort(activeId)
    setProgress(null)
    if (activeId) terminalRegistry.get(activeId)?.term.focus()
  }

  return (
    <div className="pointer-events-none absolute bottom-3 right-3 z-50 w-[300px]">
      <div className="pointer-events-auto rounded-lg border border-edge bg-panel p-3 shadow-lg">
        <div className="mb-2 flex items-center gap-2 text-xs">
          {icon}
          <span className="font-medium text-ink-1">{label}</span>
          <span className="ml-auto text-ink-3">
            {total > 0 || progress.phase === 'done' ? `${pct}%` : formatBytes(progress.bytesDone)}
          </span>
        </div>

        {progress.fileName && (
          <div className="mb-2 flex items-center justify-between gap-2 text-2xs text-ink-2">
            <span className="truncate" title={progress.fileName}>
              {progress.fileName}
            </span>
            {progress.fileCount && progress.fileCount > 1 && (
              <span className="shrink-0 tabular-nums text-ink-3">
                {progress.fileIndex ?? 1}/{progress.fileCount}
              </span>
            )}
          </div>
        )}

        <div className="h-1.5 overflow-hidden rounded-full bg-raised">
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-150"
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="mt-1.5 flex items-center justify-between text-3xs text-ink-3">
          <span>{formatBytes(progress.bytesDone)}</span>
          <span>{total > 0 ? formatBytes(total) : t('term.zmodem.unknownSize')}</span>
        </div>

        {message && progress.phase !== 'error' && progress.phase !== 'canceled' && (
          <div className="mt-1 truncate text-3xs text-ink-3" title={message}>
            {message}
          </div>
        )}

        {(canAbort || (progress.phase === 'detected' && receiving)) && (
          <div className="mt-2 flex items-center justify-end gap-2 border-t border-edge-soft pt-2">
            {progress.phase === 'detected' && receiving && (
              <button
                className="btn"
                onClick={() => {
                  if (activeId) void window.api.zmodem.chooseDir(activeId)
                }}
                title={t('term.zmodem.pickDirTitle')}
              >
                <FolderOpen size={12} />
                {t('term.zmodem.pickDir')}
              </button>
            )}
            {canAbort && (
              <button className="btn" onClick={abort} title={t('term.zmodem.abortTitle')}>
                <XCircle size={12} />
                {t('term.zmodem.abort')}
              </button>
            )}
          </div>
        )}

        {progress.phase === 'detected' && receiving && (
          <div className="mt-1 flex items-center gap-1 text-3xs text-ink-3">
            <FolderOpen size={11} />
            {t('term.zmodem.waitingDirAndHeader')}
          </div>
        )}
      </div>
    </div>
  )
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
