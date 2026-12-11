import type * as React from 'react'
import { FileText, Loader2, ScrollText, X } from 'lucide-react'
import { useSftpStore, fileTabKey } from '@/stores/sftpStore'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { baseName } from './constants'

/**
 * 编辑器文件标签 + 大日志标签 + 首开占位标签。
 *
 * 渲染为 Fragment，节点仍是标签滚动容器的直接子项，排在会话标签与 +N 提示之后。
 */
export function EditorTabs(): React.JSX.Element {
  const { t } = useI18n()
  const editing = useSftpStore((s) => s.editing)
  const editorsByKey = useSftpStore((s) => s.editorsByKey)
  const activeEditorKey = useSftpStore((s) => s.activeEditorKey)
  const editorTabs = useSftpStore((s) => s.editorTabs)
  const activateEditorTab = useSftpStore((s) => s.activateEditorTab)
  const requestCloseEditorTab = useSftpStore((s) => s.requestCloseEditorTab)
  const logsByKey = useSftpStore((s) => s.logsByKey)
  const logTabs = useSftpStore((s) => s.logTabs)
  const activeLogKey = useSftpStore((s) => s.activeLogKey)
  const activateLogTab = useSftpStore((s) => s.activateLogTab)
  const closeLogTab = useSftpStore((s) => s.closeLogTab)
  const openingEditor = useSftpStore((s) => s.openingEditor)
  const cancelOpeningEditor = useSftpStore((s) => s.cancelOpeningEditor)

  return (
    <>
      {editorTabs.map((tab) => {
        const key = fileTabKey(tab.sessionId, tab.path)
        const editor = editorsByKey[key]
        if (!editor) return null
        const active = activeEditorKey === key
        const dirty = editor.dirty === true
        const name = baseName(tab.path)
        return (
          <div
            key={key}
            data-tab-id="__editor__"
            data-editor-path={tab.path}
            className="no-drag group relative flex h-full min-w-[136px] max-w-[220px] shrink-0 cursor-default select-none items-center px-0.5 py-1"
            onMouseDown={(e) => {
              if (e.button !== 0) return
              activateEditorTab(key)
            }}
            onAuxClick={(e) => {
              if (e.button !== 1) return
              e.preventDefault()
              e.stopPropagation()
              requestCloseEditorTab(key)
            }}
            title={tab.path}
          >
            <div
              className={cn(
                'relative flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors duration-fast',
                active
                  ? 'border-edge bg-app font-medium text-ink shadow-card'
                  : 'border-transparent bg-transparent text-ink-3 hover:bg-hover/80 hover:text-ink-2'
              )}
            >
              {active && <span className="h-3.5 w-0.5 shrink-0 rounded-full bg-brand" />}
              <FileText size={11} className="shrink-0 text-ink-3" />
              <span className="min-w-0 flex-1 truncate">{name}</span>
              {dirty && (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                  title={t('files.ui.editor.unsaved')}
                  aria-label={t('files.ui.editor.unsaved')}
                />
              )}
              <button
                className={cn(
                  'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm transition-[color,background-color,opacity] duration-fast',
                  active
                    ? 'text-ink-3 hover:bg-hover hover:text-ink'
                    : 'text-ink-3 opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100'
                )}
                title={t('editor.close')}
                onClick={(e) => {
                  e.stopPropagation()
                  requestCloseEditorTab(key)
                }}
              >
                <X size={12} />
              </button>
            </div>
          </div>
        )
      })}
      {logTabs.map((tab) => {
        const log = logsByKey[tab.key]
        if (!log) return null
        const active = activeLogKey === tab.key
        return (
          <div
            key={tab.key}
            data-tab-id="__log__"
            data-log-path={tab.path}
            className="no-drag group relative flex h-full min-w-[136px] max-w-[220px] shrink-0 cursor-default select-none items-center px-0.5 py-1"
            onMouseDown={(e) => {
              if (e.button !== 0) return
              activateLogTab(tab.key)
            }}
            onAuxClick={(e) => {
              if (e.button !== 1) return
              e.preventDefault()
              e.stopPropagation()
              closeLogTab(tab.key)
            }}
            title={tab.path}
          >
            <div
              className={cn(
                'relative flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors duration-fast',
                active
                  ? 'border-edge bg-app font-medium text-ink shadow-card'
                  : 'border-transparent bg-transparent text-ink-3 hover:bg-hover/80 hover:text-ink-2'
              )}
            >
              {active && <span className="h-3.5 w-0.5 shrink-0 rounded-full bg-brand" />}
              <ScrollText size={11} className="shrink-0 text-ink-3" />
              <span className="min-w-0 flex-1 truncate">{tab.name}</span>
              <button
                className={cn(
                  'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm transition-[color,background-color,opacity] duration-fast',
                  active
                    ? 'text-ink-3 hover:bg-hover hover:text-ink'
                    : 'text-ink-3 opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100'
                )}
                title={t('editor.close')}
                onClick={(e) => {
                  e.stopPropagation()
                  closeLogTab(tab.key)
                }}
              >
                <X size={12} />
              </button>
            </div>
          </div>
        )
      })}
      {/*
        * 首开占位：前台没有编辑器时，文件标签立刻出现，名字 + 转圈 + 取消。
        * 前台已有编辑器时不开第二个标签，主工作区的慢速占位负责反馈。
        */}
      {!editing && openingEditor?.slow && (
        <div
          data-tab-id="__editor_opening__"
          className="no-drag flex h-full min-w-[136px] max-w-[220px] shrink-0 cursor-default select-none items-center px-0.5 py-1"
          title={openingEditor.path}
        >
          <div className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md border border-transparent bg-transparent px-2 text-xs text-ink-3">
            <Loader2 size={11} className="shrink-0 animate-spin" />
            <span className="min-w-0 flex-1 truncate">{baseName(openingEditor.path)}</span>
            <button
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors duration-fast hover:bg-hover hover:text-ink"
              title={t('files.ui.cancel')}
              onClick={(e) => {
                e.stopPropagation()
                cancelOpeningEditor()
              }}
            >
              <X size={11} />
            </button>
          </div>
        </div>
      )}
    </>
  )
}
