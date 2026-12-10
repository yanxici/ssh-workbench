import type * as React from 'react'
import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import { matchRule, type CompiledRule } from '@/lib/highlight'
import { useI18n } from '@/i18n'

/** 默认样本：现场最常贴进来看的三类行 —— 报错、告警、正常输出 */
const SAMPLE = [
  'root@device:~# tar -xzf fw.tar.gz',
  'tar: fw.bin: Cannot open: Permission denied',
  'WARNING: low memory, swap disabled',
  'systemd[1]: Started Session 3 of user root.',
  'ping: connect: Network is unreachable',
  'compile finished ok',
  'ERROR 1045 (28000): Access denied for user',
  'up 3 days, load average: 0.08, 0.12, 0.09'
].join('\n')

/**
 * 试匹配框。
 *
 * 为什么必须有：规则写对写错在设置页里完全看不出差别 —— 用户只能「改完回去
 * 等一条报错出现」，那是最糟糕的验证回路。这里给一段可编辑样本，
 * 实时显示每条规则命中几行、以及 8 行样本跑一遍的耗时（超过阈值标黄，
 * 用来暴露回溯风险 —— 静态体检抓不到的，这里能量出来）。
 */
export function PreviewPane({ compiled }: { compiled: CompiledRule[] }): React.JSX.Element {
  const { t } = useI18n()
  const [sample, setSample] = useState(SAMPLE)

  const result = useMemo(() => {
    const lines = sample.split('\n')
    const counts = new Map<string, number>()
    const t0 = performance.now()
    let matched = 0
    for (const line of lines) {
      const rule = matchRule(compiled, line)
      if (rule) {
        matched++
        counts.set(rule.id, (counts.get(rule.id) ?? 0) + 1)
      }
    }
    return { lines: lines.length, matched, counts, ms: performance.now() - t0 }
  }, [sample, compiled])

  const slow = result.ms > 5

  return (
    <div className="space-y-1.5 rounded-md border border-edge bg-app/40 p-2">
      <div className="flex items-center justify-between">
        <span className="text-2xs font-semibold uppercase tracking-wider text-ink-2">
          {t('settings.ext.highlight.previewTitle')}
        </span>
        <span className={cn('text-2xs', slow ? 'text-warning' : 'text-ink-3')}>
          {t('settings.ext.highlight.previewStats', {
            matched: result.matched,
            total: result.lines,
            ms: result.ms.toFixed(2)
          })}
          {slow && t('settings.ext.highlight.previewSlow')}
        </span>
      </div>
      <textarea
        className="input scroll-thin h-28 resize-none selectable py-1.5 font-mono text-2xs leading-relaxed"
        value={sample}
        spellCheck={false}
        onChange={(e) => setSample(e.target.value)}
      />
      {compiled.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {compiled.map((rule) => (
            <span
              key={rule.id}
              className="rounded-sm px-1.5 py-0.5 text-2xs"
              style={{
                backgroundColor: rule.background ?? 'transparent',
                color: rule.foreground ?? undefined,
                border: '1px solid rgb(var(--c-edge-soft))'
              }}
            >
              {rule.name || rule.pattern} · {result.counts.get(rule.id) ?? 0}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
