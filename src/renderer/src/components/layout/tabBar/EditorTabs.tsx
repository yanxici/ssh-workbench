import type * as React from 'react'
import { FileText, Loader2, X } from 'lucide-react'
import { useSftpStore } from '@/stores/sftpStore'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { baseName } from './constants'

/**
 * 编辑器文件标签 + 首开占位标签。
 *
 * 渲染为 Fragment，节点仍是标签滚动容器的直接子项，排在会话标签与 +N 提示之后。
 */
export function EditorTabs(): React.JSX.Element {
  const { t } = useI18n()
  const editing = useSftpStore((s) => s.editing)
  const editorTabs = useSftpStore((s) => s.editorTabs)
  const openEditor = useSftpStore((s) => s.openEditor)
  const removeEditorTab = useSftpStore((s) => s.removeEditorTab)
  const closeLargeLog = useSftpStore((s) => s.closeLargeLog)
  const openingEditor = useSftpStore((s) => s.openingEditor)
  const cancelOpeningEditor = useSftpStore((s) => s.cancelOpeningEditor)
  const editorTabActive = useSftpStore((s) => s.editorTabActive)
  const editorDirty = useSftpStore((s) => s.editorDirty)
  const setEditorTabActive = useSftpStore((s) => s.setEditorTabActive)
  const requestCloseEditor = useSftpStore((s) => s.requestCloseEditor)
  const hidePanel = useSftpStore((s) => s.hidePanel)

  return (
    <>
      {editorTabs.map((tab) => {
        const isCurrent =
          editing?.sessionId === tab.sessionId && editing.path === tab.path
        const active = editorTabActive && isCurrent
        const dirty = isCurrent && editorDirty
        const name = baseName(tab.path)
        return (
          <div
            key={`${tab.sessionId}:${tab.path}`}
            data-tab-id="__editor__"
            data-editor-path={tab.path}
            className="no-drag group relative flex h-full min-w-[136px] max-w-[220px] shrink-0 cursor-default select-none items-center px-0.5 py-1"
            onMouseDown={(e) => {
              if (e.button !== 0) return
              closeLargeLog()
              hidePanel()
              if (isCurrent) setEditorTabActive(true)
              else void openEditor(tab.sessionId, tab.path)
            }}
            onAuxClick={(e) => {
              if (e.button !== 1) return
              e.preventDefault()
              e.stopPropagation()
              if (isCurrent) requestCloseEditor()
              else removeEditorTab(tab.sessionId, tab.path)
            }}
            title={tab.path}
          >
            <div
              className={cn(
                'relative flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors duration-150',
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
                  'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm transition-[color,background-color,opacity] duration-150',
                  active
                    ? 'text-ink-3 hover:bg-hover hover:text-ink'
                    : 'text-ink-3 opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100'
                )}
                title={t('editor.close')}
                onClick={(e) => {
                  e.stopPropagation()
                  if (isCurrent) requestCloseEditor()
                  else removeEditorTab(tab.sessionId, tab.path)
                }}
              >
                <X size={12} />
              </button>
            </div>
          </div>
        )
      })}
      {/*
        * 首开占位：还没有旧编辑器时，文件标签立刻出现，名字 + 转圈 + 取消。
        * 有旧编辑器时不开第二个标签，主工作区的慢速占位负责反馈。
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
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink"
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
