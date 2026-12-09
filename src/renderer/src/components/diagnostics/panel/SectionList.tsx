import type * as React from 'react'
import { useMemo } from 'react'
import { CheckSquare, Copy, Loader2, MinusSquare, Pencil, Plus, Square } from 'lucide-react'
import type { DiagSection } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { useDiagStore } from '@/stores/diagStore'

/** 运行视图左栏：诊断项清单（按分组勾选，内置项「复制为自定义」，自定义项可编辑） */
export function SectionList({
  onEditSection
}: {
  onEditSection: (s: DiagSection | null) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const sections = useDiagStore((s) => s.sections)
  const selected = useDiagStore((s) => s.selected)
  const statuses = useDiagStore((s) => s.statuses)

  const grouped = useMemo(() => {
    const map = new Map<string, DiagSection[]>()
    for (const s of sections) {
      const arr = map.get(s.group) ?? []
      arr.push(s)
      map.set(s.group, arr)
    }
    return [...map.entries()]
  }, [sections])

  const selectedSet = new Set(selected)

  return (
    <div className="flex w-[300px] shrink-0 flex-col border-r border-edge bg-panel">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-edge-soft px-2.5 py-1.5">
        <span className="text-2xs font-semibold text-ink-2">{t('panel.diag.sections')}</span>
        <span className="text-2xs text-ink-3">
          {selected.length}/{sections.length}
        </span>
        <span className="flex-1" />
        <button
          className="text-2xs text-ink-3 transition-colors hover:text-ink"
          onClick={() => useDiagStore.getState().selectAll(true)}
        >
          {t('panel.diag.selectAll')}
        </button>
        <span className="text-2xs text-ink-3/50">|</span>
        <button
          className="text-2xs text-ink-3 transition-colors hover:text-ink"
          onClick={() => useDiagStore.getState().selectAll(false)}
        >
          {t('panel.diag.clear')}
        </button>
        <button
          className="btn-icon ml-1 h-5 w-5"
          title={t('panel.diag.newSection')}
          onClick={() => onEditSection(null)}
        >
          <Plus size={12} />
        </button>
      </div>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-1.5">
        {grouped.map(([group, items]) => {
          const selCount = items.filter((i) => selectedSet.has(i.id)).length
          const allSel = selCount === items.length
          const someSel = selCount > 0 && !allSel
          return (
            <div key={group} className="mb-1">
              <button
                className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-hover/60"
                onClick={() => useDiagStore.getState().setGroupSelected(group, !allSel)}
              >
                {allSel ? (
                  <CheckSquare size={12} className="shrink-0 text-accent" />
                ) : someSel ? (
                  <MinusSquare size={12} className="shrink-0 text-accent/70" />
                ) : (
                  <Square size={12} className="shrink-0 text-ink-3" />
                )}
                <span className="text-2xs font-semibold text-ink-2">{group}</span>
                <span className="text-3xs text-ink-3">
                  {selCount}/{items.length}
                </span>
              </button>

              {items.map((item) => {
                const on = selectedSet.has(item.id)
                const status = statuses[item.id]
                return (
                  <div
                    key={item.id}
                    className={cn(
                      'group flex cursor-default items-center gap-1.5 rounded-md py-1 pl-4 pr-1 transition-colors',
                      on ? 'text-ink-2 hover:bg-hover/50' : 'text-ink-3 hover:bg-hover/40'
                    )}
                    onClick={() => useDiagStore.getState().toggleSection(item.id)}
                    title={item.description ?? item.command}
                  >
                    {on ? (
                      <CheckSquare size={11} className="shrink-0 text-accent" />
                    ) : (
                      <Square size={11} className="shrink-0 text-ink-3/60" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-xs">{item.name}</span>
                    {status === 'running' && (
                      <Loader2 size={10} className="shrink-0 animate-spin text-accent" />
                    )}
                    {item.builtin ? (
                      <button
                        className="btn-icon h-5 w-5 opacity-0 group-hover:opacity-100"
                        title={t('panel.diag.copyCustom')}
                        onClick={(e) => {
                          e.stopPropagation()
                          onEditSection(item)
                        }}
                      >
                        <Copy size={10} />
                      </button>
                    ) : (
                      <button
                        className="btn-icon h-5 w-5 opacity-0 group-hover:opacity-100"
                        title={t('panel.diag.editCustom')}
                        onClick={(e) => {
                          e.stopPropagation()
                          onEditSection(item)
                        }}
                      >
                        <Pencil size={10} />
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>
    </div>
  )
}
