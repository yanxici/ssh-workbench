import * as React from 'react'
import { Gauge, PauseCircle, PlayCircle, Wifi, X } from 'lucide-react'
import type { MetricsSample } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { EmptyState, GlassSurface, StatusDot, STATUS_TONE } from '@/components/ui'
import { useMetricsStore, type SessionSeries } from '@/stores/metricsStore'
import { useSessionStore, useSshSessions } from '@/stores/sessionStore'

/**
 * 资源仪表盘（覆盖主区域）：实时 CPU / 内存 / 磁盘 / 温度 / 网络曲线。
 * 采样在主进程侧进行（3s 一帧），这里只做滚动序列渲染（每会话最多 120 点）。
 */
export function MetricsPanel(): React.JSX.Element | null {
  const { t } = useI18n()
  const panelOpen = useMetricsStore((s) => s.panelOpen)
  const monitored = useMetricsStore((s) => s.monitored)
  const order = useMetricsStore((s) => s.order)

  const close = (): void => useMetricsStore.getState().setPanelOpen(false)
  const syncVisibility = useMetricsStore((s) => s.syncVisibility)
  React.useEffect(() => {
    if (!panelOpen) return
    document.addEventListener('visibilitychange', syncVisibility)
    syncVisibility()
    return () => document.removeEventListener('visibilitychange', syncVisibility)
  }, [panelOpen, syncVisibility])
  // 面板按钮上写着「关闭 (Esc)」，这里必须真的响应 Esc
  useOverlayEscape(panelOpen, close)
  if (!panelOpen) return null

  return (
    <div className="panel-shell fixed inset-x-0 z-(--z-panel) flex flex-col bg-app">
      <div className="glass-chrome flex h-9 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
        <Gauge size={14} className="text-accent" />
        <span className="text-xs font-semibold">{t('panel.metrics.title')}</span>
        <span className="text-2xs text-ink-3">{t('panel.metrics.subtitle')}</span>
        <span className="flex-1" />
        <button className="btn-icon" title={t('panel.metrics.closeEsc')} onClick={close}>
          <X size={14} />
        </button>
      </div>

      <div className="flex min-h-0 flex-1">
        <MonitorTargets />
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3">
          {order.length === 0 ? (
            <EmptyState
              icon={<Gauge size={30} />}
              title={t('panel.metrics.emptyTitle')}
              hint={t('panel.metrics.emptyHint')}
            />
          ) : (
            <div className="space-y-3">
              {order.map((id) => (
                <SessionCard key={id} series={monitored[id]} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 *  左：监控目标
 * ------------------------------------------------------------------ */

function MonitorTargets(): React.JSX.Element {
  const { t } = useI18n()
  const sessions = useSshSessions()
  const monitored = useMetricsStore((s) => s.monitored)

  return (
    <div className="glass-rail flex rail-w shrink-0 flex-col border-r border-edge bg-panel">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-edge-soft px-2.5 py-1.5">
        <span className="text-2xs font-semibold text-ink-2">{t('panel.metrics.targets')}</span>
        <span className="text-2xs text-ink-3">
          {Object.keys(monitored).length}/{sessions.filter((s) => s.status === 'connected').length}
        </span>
        <span className="flex-1" />
        <button
          className="text-2xs text-ink-3 transition-colors hover:text-ink"
          onClick={() => void useMetricsStore.getState().startAllConnected()}
        >
          {t('panel.metrics.startAll')}
        </button>
        <span className="text-2xs text-ink-3/50">|</span>
        <button
          className="text-2xs text-ink-3 transition-colors hover:text-ink"
          onClick={() => void useMetricsStore.getState().stopAll()}
        >
          {t('panel.metrics.stopAll')}
        </button>
      </div>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-1.5">
        {sessions.length === 0 && (
          <div className="px-2 py-4 text-2xs leading-relaxed text-ink-3">
            {t('panel.metrics.noSessions')}
          </div>
        )}
        {sessions.map((s) => {
          const selectable = s.status === 'connected'
          const isMonitored = Boolean(monitored[s.id])
          return (
            <div
              key={s.id}
              className={cn(
                'mb-0.5 flex items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors',
                selectable ? 'hover:bg-hover/60' : 'opacity-60'
              )}
            >
              <StatusDot
                tone={isMonitored ? 'success' : STATUS_TONE[s.status]}
                pulse={isMonitored || s.status === 'connecting'}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs text-ink-2">{s.title}</div>
                <div className="truncate font-mono text-3xs text-ink-3">
                  {s.target}
                </div>
              </div>
              <button
                className={cn(
                  'btn-icon h-5 w-5 shrink-0',
                  isMonitored ? 'text-success' : 'text-ink-3'
                )}
                disabled={!selectable}
                title={isMonitored ? t('panel.metrics.stopMonitor') : t('panel.metrics.startMonitor')}
                onClick={() =>
                  isMonitored
                    ? void useMetricsStore.getState().stop(s.id)
                    : void useMetricsStore.getState().start(s.id)
                }
              >
                {isMonitored ? <PauseCircle size={12} /> : <PlayCircle size={12} />}
              </button>
            </div>
          )
        })}
      </div>

      <div className="shrink-0 border-t border-edge-soft px-2.5 py-1.5 text-3xs leading-relaxed text-ink-3">
        {t('panel.metrics.footerHint')}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 *  单会话卡片
 * ------------------------------------------------------------------ */

function SessionCard({ series }: { series?: SessionSeries }): React.JSX.Element | null {
  const { t } = useI18n()
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === series?.sessionId))
  if (!series) return null

  const samples = series.samples
  const last: MetricsSample | undefined = samples[samples.length - 1]

  const pick = (fn: (s: MetricsSample) => number | undefined): number[] =>
    samples.map(fn).filter((v): v is number => v !== undefined)

  const cpu = pick((s) => s.cpuPercent)
  const mem = pick((s) => s.memPercent)
  const disk = pick((s) => s.diskPercent)
  const temp = pick((s) => s.tempC)
  const rx = pick(rxRate)
  const tx = pick(txRate)

  const title = session?.title ?? series.sessionId
  const sessionGone = !session || session.status !== 'connected'

  return (
    <GlassSurface level="card" radius={2} className="rounded-lg border border-edge-soft bg-panel">
      <div className="flex items-center gap-2 border-b border-edge-soft px-3 py-2">
        <Wifi size={13} className={cn('shrink-0', sessionGone ? 'text-ink-3' : 'text-success')} />
        <span className="text-xs font-semibold text-ink">{title}</span>
        <span className="font-mono text-3xs text-ink-3">
          {session ? session.target : ''}
        </span>
        <span className="flex-1" />
        <span className="font-mono text-3xs text-ink-3">
          {samples.length > 0
            ? t('panel.metrics.sampledCount', { count: samples.length })
            : t('panel.metrics.sampling')}
        </span>
        <button
          className="btn-icon h-5 w-5"
          title={t('panel.metrics.stopMonitor')}
          onClick={() => void useMetricsStore.getState().stop(series.sessionId)}
        >
          <X size={11} />
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2 p-2.5 xl:grid-cols-3">
        <MetricTile
          label={t('panel.metrics.cpu')}
          value={last?.cpuPercent !== undefined ? `${last.cpuPercent.toFixed(1)}%` : '--'}
          accent={last?.cpuPercent !== undefined && last.cpuPercent > 85 ? 'danger' : 'accent'}
          series={[{ values: cpu, token: 'accent' }]}
          max={100}
          hint={
            last?.load1 !== undefined ? t('panel.metrics.loadHint', { load: last.load1 }) : undefined
          }
        />
        <MetricTile
          label={t('panel.metrics.memory')}
          value={last?.memPercent !== undefined ? `${last.memPercent.toFixed(1)}%` : '--'}
          accent={last?.memPercent !== undefined && last.memPercent > 90 ? 'danger' : 'success'}
          series={[{ values: mem, token: 'success' }]}
          max={100}
          hint={
            last?.memUsedMb !== undefined && last.memTotalMb !== undefined
              ? `${last.memUsedMb} / ${last.memTotalMb} MB`
              : undefined
          }
        />
        <MetricTile
          label={t('panel.metrics.disk')}
          value={last?.diskPercent !== undefined ? `${last.diskPercent.toFixed(1)}%` : '--'}
          accent={last?.diskPercent !== undefined && last.diskPercent > 90 ? 'danger' : 'warning'}
          series={[{ values: disk, token: 'warning' }]}
          max={100}
          hint={
            last?.diskUsedGb !== undefined && last.diskTotalGb !== undefined
              ? `${last.diskUsedGb} / ${last.diskTotalGb} GB`
              : undefined
          }
        />
        <MetricTile
          label={t('panel.metrics.temp')}
          value={last?.tempC !== undefined ? `${last.tempC.toFixed(1)}℃` : '--'}
          accent={last?.tempC !== undefined && last.tempC > 75 ? 'danger' : 'warning'}
          series={[{ values: temp, token: 'warning' }]}
          hint={undefined}
        />
        <MetricTile
          label={t('panel.metrics.network')}
          value={`↓${fmtBps(rxRate(last))} · ↑${fmtBps(txRate(last))}`}
          accent="accent"
          series={[
            { values: rx, token: 'accent' },
            { values: tx, token: 'success' }
          ]}
          hint={t('panel.metrics.networkLegend')}
        />
        <MetricTile
          label={t('panel.metrics.loadavg')}
          value={last?.load1 !== undefined ? String(last.load1) : '--'}
          accent="accent"
          series={[]}
          hint={t('panel.metrics.loadavgHint')}
        />
      </div>
    </GlassSurface>
  )
}

function rxRate(s?: MetricsSample): number | undefined {
  return s?.netRxBps ?? (s?.netRxKbps === undefined ? undefined : s.netRxKbps * 1024)
}

function txRate(s?: MetricsSample): number | undefined {
  return s?.netTxBps ?? (s?.netTxKbps === undefined ? undefined : s.netTxKbps * 1024)
}

function fmtBps(v?: number): string {
  if (v === undefined) return '--'
  if (v < 1024) return `${Number(v.toFixed(2))} B/s`
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(2)} KB/s`
  return `${(v / 1024 ** 2).toFixed(2)} MB/s`
}

/* ------------------------------------------------------------------ *
 *  指标块 + 迷你曲线（纯 SVG，无图表库）
 * ------------------------------------------------------------------ */

const ACCENT_TEXT: Record<string, string> = {
  accent: 'text-accent',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger'
}

/**
 * 曲线配色 token。
 *
 * 原来这里直接写死了 GitHub 暗色板那套十六进制值（亮蓝 / 亮绿 / 暗黄 / 橙），
 * 在浅色主题和 6 套配色下都和周围对不上 —— 换成 token，实际颜色在渲染时从
 * CSS 变量读，主题切换自动跟随，也不用再维护第二份色板。
 */
type SeriesToken = 'accent' | 'success' | 'warning' | 'danger'

/** token → 可用的 CSS 颜色（--c-* 是三通道数值，必须用 rgb() 包起来） */
const SERIES_VAR: Record<SeriesToken, string> = {
  accent: 'rgb(var(--c-accent))',
  success: 'rgb(var(--c-success))',
  warning: 'rgb(var(--c-warning))',
  danger: 'rgb(var(--c-danger))'
}

/**
 * 曲线填充用的半透明色。
 *
 * SVG 的 `fill` 属性不支持 `color-mix()` 在所有旧内核上都生效，但支持
 * `rgb(r g b / a)`；这里用 CSS 变量 + 固定透明度拼出来，避免再写死一份颜色。
 */
const SERIES_FILL: Record<SeriesToken, string> = {
  accent: 'rgb(var(--c-accent) / 0.12)',
  success: 'rgb(var(--c-success) / 0.12)',
  warning: 'rgb(var(--c-warning) / 0.12)',
  danger: 'rgb(var(--c-danger) / 0.12)'
}

function MetricTile({
  label,
  value,
  accent,
  series,
  max,
  hint
}: {
  label: string
  value: string
  accent: keyof typeof ACCENT_TEXT
  series: Array<{ values: number[]; token: SeriesToken }>
  max?: number
  hint?: string
}): React.JSX.Element {
  return (
    <div className="glass-bento-tile rounded-md border border-edge-soft bg-app/40 px-2.5 py-2">
      <div className="flex items-baseline gap-2">
        <span className="text-3xs tracking-wide text-ink-3">{label}</span>
      </div>
      <div className={cn('mt-0.5 font-mono text-base leading-tight', ACCENT_TEXT[accent])}>
        {value}
      </div>
      {series.length > 0 && series.some((s) => s.values.length >= 2) && (
        <Sparkline series={series} max={max} />
      )}
      {hint && <div className="mt-1 truncate font-mono text-3xs text-ink-3">{hint}</div>}
    </div>
  )
}

/**
 * 迷你趋势图：所有序列按统一点数归一化到同一 x 轴；
 * 未指定 max 时自适应（趋势更清晰），指定时用于百分比类固定量程。
 *
 * 颜色由 token 决定（见 SERIES_VAR），不接收裸色值 —— 否则主题一换就花。
 */
function Sparkline({
  series,
  max,
  height = 34
}: {
  series: Array<{ values: number[]; token: SeriesToken }>
  max?: number
  height?: number
}): React.JSX.Element {
  const W = 240
  const H = height
  const count = Math.max(...series.map((s) => s.values.length), 2)

  const allValues = series.flatMap((s) => s.values)
  const autoMax = Math.max(...allValues, 0)
  const upper = max ?? Math.max(autoMax * 1.15, autoMax <= 5 ? 5 : 1)

  const pathFor = (values: number[]): string => {
    if (values.length === 0) return ''
    return values
      .map((v, i) => {
        const x = (i / (count - 1)) * W
        const y = H - 2 - Math.min(Math.max(v / upper, 0), 1) * (H - 6)
        return `${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')
  }

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className="mt-1.5 w-full"
      style={{ height: H }}
    >
      {series.map((s, idx) => {
        const points = pathFor(s.values)
        if (!points) return null
        const area = `0,${H} ${points} ${W},${H}`
        return (
          <g key={idx}>
            <polygon points={area} fill={SERIES_FILL[s.token]} />
            <polyline
              points={points}
              fill="none"
              stroke={SERIES_VAR[s.token]}
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          </g>
        )
      })}
    </svg>
  )
}
