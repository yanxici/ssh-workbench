import type * as React from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { isImeComposing } from '@/lib/ime'
import { useI18n } from '@/i18n'
import type { TerminalSearch } from './useTerminalSearch'

/** 终端右上角的查找条（Ctrl+F / 右键「查找」/ 串口关键字命中打开） */
export function TerminalSearchBar({ search }: { search: TerminalSearch }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="absolute right-3 top-2 z-10 flex animate-pop-in items-center gap-1 rounded-lg border border-edge bg-panel px-2 py-1 shadow-pop">
      <Search size={12} className="text-ink-3" />
      <input
        autoFocus
        value={search.text}
        onChange={(e) => {
          search.setText(e.target.value)
          search.run(e.target.value)
        }}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return
          if (e.key === 'Enter') search.run(search.text, e.shiftKey)
          if (e.key === 'Escape') search.close()
        }}
        placeholder={t('term.view.searchPlaceholder')}
        className="h-6 w-44 selectable border-none bg-transparent text-xs text-ink outline-hidden placeholder:text-ink-3"
      />
      <span className="min-w-[52px] text-center font-mono text-2xs text-ink-3">
        {search.count.count > 0
          ? `${search.count.index + 1}/${search.count.count}`
          : t('term.view.searchNoResult')}
      </span>
      <button
        className="btn-icon h-5 w-5"
        onClick={() => search.run(search.text, true)}
        title={t('editor.prevMatch')}
      >
        <ChevronUp size={12} />
      </button>
      <button
        className="btn-icon h-5 w-5"
        onClick={() => search.run(search.text)}
        title={t('editor.nextMatch')}
      >
        <ChevronDown size={12} />
      </button>
      <button className="btn-icon h-5 w-5" onClick={search.close} title={t('editor.closeFind')}>
        <X size={12} />
      </button>
    </div>
  )
}
