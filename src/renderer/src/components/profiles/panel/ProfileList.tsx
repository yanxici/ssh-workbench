import type * as React from 'react'
import { Search } from 'lucide-react'
import type { DeviceProfile } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { useProfileStore } from '@/stores/profileStore'
import { filterProfiles } from './profileForm'

/** 左侧档案列表：搜索框 + 过滤后的档案行 */
export function ProfileList({
  profiles,
  keyword,
  selectedId
}: {
  profiles: DeviceProfile[]
  keyword: string
  selectedId: string | null
}): React.JSX.Element {
  const { t } = useI18n()
  const filtered = filterProfiles(profiles, keyword)

  return (
    <div className="flex w-[280px] shrink-0 flex-col border-r border-edge bg-panel">
      <div className="shrink-0 p-2 pb-1.5">
        <div className="relative">
          <Search
            size={12}
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-3"
          />
          <input
            className="input pl-7"
            placeholder={t('panel.profiles.searchPlaceholder')}
            value={keyword}
            onChange={(e) => useProfileStore.getState().setKeyword(e.target.value)}
          />
        </div>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-1.5">
        {filtered.length === 0 && (
          <div className="px-2 py-4 text-2xs leading-relaxed text-ink-3">
            {profiles.length === 0
              ? t('panel.profiles.emptyList')
              : t('panel.profiles.emptySearch')}
          </div>
        )}
        {filtered.map((p) => (
          <button
            key={p.id}
            className={cn(
              'mb-0.5 flex w-full flex-col rounded-md px-2 py-1.5 text-left transition-colors',
              p.id === selectedId ? 'bg-accent/15' : 'hover:bg-hover/60'
            )}
            onClick={() => useProfileStore.getState().select(p.id)}
          >
            <span className="flex items-center gap-1.5">
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-xs',
                  p.id === selectedId ? 'text-ink' : 'text-ink-2'
                )}
              >
                {p.customerName}
              </span>
              {p.connectionIds.length > 0 && (
                <span className="shrink-0 font-mono text-3xs text-ink-3">
                  {t('panel.profiles.connCount', { count: p.connectionIds.length })}
                </span>
              )}
            </span>
            <span className="mt-0.5 truncate text-3xs text-ink-3">
              {[p.deviceModel, p.project].filter(Boolean).join(' · ') || p.sn || '—'}
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}
