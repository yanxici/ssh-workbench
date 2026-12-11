import type * as React from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import type { ExplorerTabKey } from '@/lib/cwdFollow'

/** Tab 行：工作区 / 文件系统。
 *
 * 用与命令面板「全部 / 收藏 / 最近」完全一致的分段控件外观（bg-raised 外壳 +
 * 选中项白底微投影），而不是自造的「下划线 Tab」。理由：侧栏 6 个面板里只有
 * 这里用下划线，切面板时视觉语言不统一；分段控件还能让「当前在哪一栏」在
 * 280px 宽度下更清楚。 */
export function ExplorerTabs({
  tab,
  onChange
}: {
  tab: ExplorerTabKey
  onChange: (t: ExplorerTabKey) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const items: Array<{ key: ExplorerTabKey; label: string }> = [
    { key: 'workspace', label: t('files.ui.explorer.tabWorkspace') },
    { key: 'fs', label: t('files.ui.explorer.tabFs') },
    { key: 'transfer', label: t('files.ui.explorer.tabTransfer') }
  ]
  return (
    <div className="flex shrink-0 items-center gap-1 px-2 pb-1.5 pt-1.5">
      <div className="flex items-center gap-0.5 rounded-md bg-raised p-0.5">
        {items.map((it) => {
          const on = tab === it.key
          return (
            <button
              key={it.key}
              className={cn(
                'flex h-6 items-center whitespace-nowrap rounded-sm px-2 text-2xs transition-colors duration-fast',
                on
                  ? 'bg-app font-medium text-ink shadow-[0_1px_2px_rgb(0_0_0/0.06)]'
                  : 'text-ink-3 hover:text-ink-2'
              )}
              onClick={() => onChange(it.key)}
            >
              {it.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}
