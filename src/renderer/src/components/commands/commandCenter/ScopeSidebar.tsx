import type * as React from 'react'
import { ArrowDownUp, Clock3, Folder, Layers, Plus, Star } from 'lucide-react'
import { sameScope, type Scope, type ScopeEntry } from '@/lib/commandSearch'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'

/** 左：范围索引（全部 / 最近 / 最常用 / 已收藏 / 各分组，分组支持 a/b 层级） */
export function ScopeSidebar({
  scopes,
  scope,
  onPick,
  onNew
}: {
  scopes: ScopeEntry[]
  scope: Scope
  onPick: (next: Scope) => void
  onNew: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="scroll-thin flex w-[184px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-edge bg-app p-1.5">
      {scopes.map((entry, i) => {
        const virtual = entry.scope.kind !== 'group'
        const selected = sameScope(entry.scope, scope)
        // 虚拟范围与分组之间加一条分隔
        const showSep = i > 0 && !virtual && scopes[i - 1]?.scope.kind !== 'group'
        return (
          <div key={`${entry.scope.kind}:${entry.scope.group ?? ''}`}>
            {showSep && <div className="my-1 h-px bg-edge-soft" />}
            <button
              className={cn(
                'group relative flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs transition-[color,background-color,transform,scale] duration-fast active:scale-[0.98]',
                selected ? 'bg-hover text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink',
                // 层级分组缩进
                entry.depth > 0 && 'pl-4'
              )}
              style={entry.depth > 0 ? { paddingLeft: 6 + entry.depth * 10 } : undefined}
              onClick={() => onPick(entry.scope)}
            >
              {/*
               * 选中项左侧一道 2px 品牌绿，比整块蓝底更克制
               */}
              {selected && (
                <span className="absolute inset-y-1 left-0 w-0.5 rounded-r bg-brand" />
              )}
              <span
                className={cn(
                  'flex h-3.5 w-3.5 shrink-0 items-center justify-center',
                  selected ? 'text-ink-2' : 'text-ink-3'
                )}
              >
                {entry.scope.kind === 'all' && <Layers size={11} />}
                {entry.scope.kind === 'recent' && <Clock3 size={11} />}
                {entry.scope.kind === 'frequent' && <ArrowDownUp size={11} />}
                {entry.scope.kind === 'pinned' && <Star size={11} />}
                {entry.scope.kind === 'group' && <Folder size={11} />}
              </span>
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              <span className="shrink-0 font-mono text-2xs text-ink-3">{entry.count}</span>
            </button>
          </div>
        )
      })}
      <div className="mt-auto pt-1.5">
        <button
          className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-ink-3 transition-[color,background-color,transform,scale] duration-fast hover:bg-hover hover:text-ink active:scale-[0.98]"
          onClick={onNew}
        >
          <Plus size={11} />
          {t('cmd.center.newCommand')}
        </button>
      </div>
    </div>
  )
}
