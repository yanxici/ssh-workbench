import type * as React from 'react'
import { ChevronDown, ChevronUp, Replace, Search, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import type { EditorSearchState } from './useEditorSearch'
import type { FindReplaceActions } from './useFindReplace'

/** 查找 / 替换浮层（Ctrl+F / Ctrl+H） */
export function EditorFindBar({
  search,
  find
}: {
  search: EditorSearchState
  find: FindReplaceActions
}): React.JSX.Element {
  const { t } = useI18n()
  const {
    query,
    setQuery,
    replacement,
    setReplacement,
    caseSensitive,
    setCaseSensitive,
    replaceOpen,
    searching,
    matches,
    totalMatches,
    searchTruncated,
    setActiveMatch
  } = search
  const { displayMatchIdx, jumpMatch, closeFind, handleReplaceOne, handleReplaceAll } = find
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b border-edge bg-panel px-3 py-2 text-xs">
      <div className="flex items-center gap-1.5">
        <Search size={12} className="shrink-0 text-ink-3" />
        <input
          data-editor-find-input=""
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActiveMatch(-1)
          }}
          onKeyDown={find.handleFindInputKeyDown}
          placeholder={t('editor.findPlaceholder')}
          className="input h-6 flex-1 font-mono text-2xs"
        />
        <button
          type="button"
          className={`btn h-6 px-1.5 font-mono text-2xs ${caseSensitive ? 'btn-primary' : ''}`}
          title={t('editor.caseSensitive')}
          onClick={() => {
            setCaseSensitive((value) => !value)
            setActiveMatch(-1)
          }}
        >
          Aa
        </button>
        <span
          data-editor-find-status=""
          className="min-w-14 text-center font-mono text-2xs text-ink-3"
        >
          {searching
            ? t('editor.searching')
            : query
              ? matches.length > 0
                ? displayMatchIdx > 0
                  ? t('editor.matchOf', {
                      current: displayMatchIdx,
                      total: totalMatches
                    }) + (searchTruncated ? '+' : '')
                  : t('editor.matchCount', {
                      total: `${totalMatches}${searchTruncated ? '+' : ''}`
                    })
                : t('editor.noMatch')
              : ''}
        </span>
        <button
          type="button"
          className="btn-icon h-6 w-6"
          data-editor-find-prev=""
          disabled={matches.length === 0}
          title={t('editor.prevMatch')}
          onClick={() => jumpMatch('prev')}
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="btn-icon h-6 w-6"
          data-editor-find-next=""
          disabled={matches.length === 0}
          title={t('editor.nextMatch')}
          onClick={() => jumpMatch('next')}
        >
          <ChevronDown size={13} />
        </button>
        <button
          type="button"
          className="btn-icon h-6 w-6"
          title={t('editor.closeFind')}
          onClick={closeFind}
        >
          <X size={13} />
        </button>
      </div>
      {replaceOpen && (
        <div className="flex items-center gap-1.5">
          <Replace size={12} className="shrink-0 text-ink-3" />
          <input
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={find.handleReplaceInputKeyDown}
            placeholder={t('editor.replacePlaceholder')}
            className="input h-6 flex-1 font-mono text-2xs"
          />
          <button
            type="button"
            className="btn h-6 px-2 text-2xs"
            disabled={matches.length === 0}
            onClick={handleReplaceOne}
          >
            {t('editor.replaceOne')}
          </button>
          <button
            type="button"
            className="btn h-6 px-2 text-2xs"
            disabled={matches.length === 0}
            onClick={handleReplaceAll}
          >
            {t('editor.replaceAll')}
          </button>
        </div>
      )}
    </div>
  )
}
