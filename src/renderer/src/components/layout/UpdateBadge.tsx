import type * as React from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowUpCircle,
  Check,
  Download,
  ExternalLink,
  Loader2,
  RotateCcw,
  X
} from 'lucide-react'
import type { UpdateStatus } from '@shared/types'
import {
  formatMB,
  formatRemaining,
  isUpdateVisible,
  useUpdateStore
} from '@/stores/updateStore'
import { cn } from '@/lib/utils'
import { withMinVisible } from '@/lib/progress'
import { ProgressBar } from '@/components/ui'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useI18n, type I18nKey } from '@/i18n'
import {
  UpdateInstallConfirmModal,
  UpdateUnsignedNotice
} from '@/components/settings/UpdateInstallConfirmModal'

/**
 * 标题栏右侧的更新入口。
 *
 * 交互刻意做成「一个 chip + 一个下拉面板」，而不是弹 modal：
 * 现场正在盯着终端跑命令时，更新提示不该抢焦点。chip 只是个安静的小按钮，
 * 用户想处理才点开 —— 这就是「现代软件」那种「旁边提示更新、一键更新」的手感。
 *
 * 四种形态（由主进程的 phase 决定）：
 *   checking    转圈 + 「检查中」
 *   available   箭头 + 「更新」，点开面板显示版本与更新说明
 *   downloading 进度环/百分比，点开看详细进度
 *   downloaded  「重启安装」，点开确认
 */

/** chip 上的文案与图标 */
function chipContent(
  status: UpdateStatus,
  t: (key: I18nKey, vars?: Record<string, string | number>) => string
): {
  icon: React.JSX.Element
  label: string
  spin?: boolean
} {
  switch (status.phase) {
    case 'checking':
      return { icon: <Loader2 size={12} />, label: t('common.update.chip.checking'), spin: true }
    case 'downloading':
      return {
        icon: <Download size={12} />,
        label:
          status.percent !== undefined
            ? `${Math.floor(status.percent)}%`
            : t('common.update.chip.downloading')
      }
    case 'downloaded':
      return { icon: <RotateCcw size={12} />, label: t('common.update.chip.downloaded') }
    case 'available':
      return { icon: <ArrowUpCircle size={12} />, label: t('common.update.chip.available') }
    default:
      return { icon: <Check size={12} />, label: t('common.update.chip.latest') }
  }
}

export function UpdateBadge(): React.JSX.Element | null {
  const { t } = useI18n()
  const status = useUpdateStore((s) => s.status)
  const panelOpen = useUpdateStore((s) => s.panelOpen)
  const setPanelOpen = useUpdateStore((s) => s.setPanelOpen)
  const download = useUpdateStore((s) => s.download)
  const install = useUpdateStore((s) => s.install)
  const later = useUpdateStore((s) => s.later)
  const check = useUpdateStore((s) => s.check)
  const openRelease = useUpdateStore((s) => s.openRelease)

  const btnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null)
  const [confirmInstallOpen, setConfirmInstallOpen] = useState(false)

  /* 面板用 fixed 定位：标题栏祖先带 overflow-hidden，absolute 会被裁掉 */
  useLayoutEffect(() => {
    if (!panelOpen || !btnRef.current) {
      setPos(null)
      return
    }
    const r = btnRef.current.getBoundingClientRect()
    setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) })
  }, [panelOpen, status?.phase, status?.percent])

  const visible = isUpdateVisible(status)
  const isDownloaded = status?.phase === 'downloaded'

  /* Esc 收起走弹层栈：自己挂 capture 监听会抢在设置面板/确认框之前关掉它；
   * 仅当徽章可见时才占栈位，避免状态切到 error/idle 渲染 null 后留下幽灵条目锁死全局快捷键 */
  useOverlayEscape(panelOpen && visible, () => setPanelOpen(false))

  useEffect(() => {
    if (confirmInstallOpen && !isDownloaded) setConfirmInstallOpen(false)
  }, [confirmInstallOpen, isDownloaded])

  /* 点面板外收起 */
  useEffect(() => {
    if (!panelOpen) return
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node
      if (panelRef.current?.contains(t)) return
      if (btnRef.current?.contains(t)) return
      setPanelOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [panelOpen, setPanelOpen])

  // 面板打开着却不再可见（例如检查完是最新、或下载/检查切到 error 隐藏）→ 自动收起
  useEffect(() => {
    if (!panelOpen) return
    if (!visible) setPanelOpen(false)
  }, [panelOpen, visible, setPanelOpen])

  if (!visible || !status) return null

  const chip = chipContent(status, t)

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        /*
         * 用 titlebar-btn 的尺寸感，但宽度按内容撑开，所以单独拼类。
         * 配色走 ink 系而不是 on-brand：标题栏改中性面板底之后，
         * on-brand（品牌色之上的字色）落在这里会失去对比度。
         */
        className={cn(
          'no-drag inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-2xs',
          'text-ink-2 transition-colors duration-fast hover:bg-hover hover:text-ink',
          panelOpen && 'bg-hover text-ink'
        )}
        title={
          status.phase === 'available'
            ? t('common.update.title.available', { version: status.latestVersion ?? '' })
            : status.phase === 'downloaded'
              ? t('common.update.title.downloaded')
              : status.phase === 'downloading'
                ? t('common.update.title.downloading')
                : t('common.update.title.checking')
        }
        aria-label={t('common.update.ariaLabel')}
        onClick={() => setPanelOpen(!panelOpen)}
      >
        <span className={cn('inline-flex', chip.spin && 'animate-spin')}>{chip.icon}</span>
        <span className="tabular-nums">{chip.label}</span>
      </button>

      {panelOpen && pos && (
        <div
          ref={panelRef}
          className="no-drag fixed z-(--z-toast) w-[320px] overflow-hidden rounded-md border border-edge bg-panel text-ink shadow-pop"
          style={{ top: pos.top, right: pos.right }}
          role="dialog"
          aria-label={t('common.update.ariaLabel')}
        >
          {/*
            * 头部：版本对比
            */}
          <div className="flex items-start gap-2 border-b border-edge-soft px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold">
                {status.phase === 'available' && t('common.update.header.available')}
                {status.phase === 'downloading' && t('common.update.header.downloading')}
                {status.phase === 'downloaded' && t('common.update.header.downloaded')}
                {status.phase === 'checking' && t('common.update.header.checking')}
              </div>
              <div className="mt-0.5 font-mono text-2xs text-ink-3">
                {status.currentVersion}
                {status.latestVersion && status.latestVersion !== status.currentVersion && (
                  <>
                    {' → '}
                    <span className="text-brand">{status.latestVersion}</span>
                  </>
                )}
                {status.sourceLabel && (
                  <span className="ml-1.5 font-sans text-3xs text-ink-3/80">
                    ({status.sourceLabel})
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              className="titlebar-btn h-6! w-6! text-ink-3 hover:bg-hover! hover:text-ink!"
              title={t('common.ui.close')}
              aria-label={t('common.ui.close')}
              onClick={() => setPanelOpen(false)}
            >
              <X size={12} />
            </button>
          </div>

          {status.phase === 'downloading' && (
            <div className="border-b border-edge-soft px-3 py-2.5">
              <ProgressBar size="sm" value={withMinVisible(status.percent ?? 0)} />
              <div className="mt-1.5 flex items-center justify-between font-mono text-2xs text-ink-3">
                <span>
                  {formatMB(status.transferred)} / {formatMB(status.total)}
                </span>
                <span>
                  {formatRemaining(status.transferred, status.total, status.bytesPerSecond) ??
                    `${Math.floor(status.percent ?? 0)}%`}
                </span>
              </div>
            </div>
          )}

          {status.releaseNotes && (status.phase === 'available' || status.phase === 'downloaded') && (
            <div className="scroll-thin max-h-40 overflow-y-auto border-b border-edge-soft px-3 py-2">
              <pre className="whitespace-pre-wrap wrap-break-word font-sans text-2xs leading-relaxed text-ink-2">
                {status.releaseNotes}
              </pre>
            </div>
          )}

          {status.phase === 'downloaded' && (
            <div className="border-b border-edge-soft px-3 py-2">
              <UpdateUnsignedNotice className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-2xs leading-relaxed text-warning" />
            </div>
          )}

          <div className="flex items-center gap-1.5 px-3 py-2">
            {status.phase === 'available' && (
              <>
                <button
                  type="button"
                  className="inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-sm bg-brand px-2 text-2xs font-medium text-on-brand transition-opacity duration-fast hover:opacity-90"
                  onClick={() => void download()}
                >
                  <Download size={12} className="shrink-0" />
                  <span className="truncate">{t('common.update.now')}</span>
                </button>
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-sm px-2 text-2xs text-ink-3 hover:bg-hover hover:text-ink"
                  onClick={() => void later()}
                >
                  {t('common.update.later')}
                </button>
              </>
            )}

            {status.phase === 'downloading' && (
              <span className="flex-1 text-2xs text-ink-3">
                {t('common.update.downloadingNote')}
              </span>
            )}

            {status.phase === 'downloaded' && (
              <>
                <button
                  type="button"
                  className="inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-sm bg-brand px-2 text-2xs font-medium text-on-brand transition-opacity duration-fast hover:opacity-90"
                  onClick={() => {
                    setPanelOpen(false)
                    setConfirmInstallOpen(true)
                  }}
                >
                  <RotateCcw size={12} className="shrink-0" />
                  <span className="truncate">{t('common.update.installNow')}</span>
                </button>
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-sm px-2 text-2xs text-ink-3 hover:bg-hover hover:text-ink"
                  onClick={() => void later()}
                >
                  {t('common.update.later')}
                </button>
              </>
            )}

            {status.phase === 'checking' && (
              <button
                type="button"
                disabled
                className="inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-sm border border-edge px-2 text-2xs text-ink-3"
              >
                <Loader2 size={12} className="shrink-0 animate-spin" />
                <span className="truncate">{t('common.update.pleaseWait')}</span>
              </button>
            )}

            <button
              type="button"
              className={cn(
                'inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-2 text-2xs text-ink-3',
                'hover:bg-hover hover:text-ink'
              )}
              title={t('common.update.openRelease')}
              onClick={() => void openRelease()}
            >
              <ExternalLink size={12} />
            </button>
            <button
              type="button"
              className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-sm px-2 text-2xs text-ink-3 transition-colors duration-fast hover:bg-hover hover:text-ink"
              title={t('common.update.recheck')}
              onClick={() => void check()}
            >
              <RotateCcw size={12} />
            </button>
          </div>
        </div>
      )}

      <UpdateInstallConfirmModal
        open={confirmInstallOpen && isDownloaded}
        version={status.latestVersion}
        onCancel={() => setConfirmInstallOpen(false)}
        onConfirm={() => {
          setConfirmInstallOpen(false)
          void install()
        }}
      />
    </>
  )
}
