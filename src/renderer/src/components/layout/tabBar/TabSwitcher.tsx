import type * as React from 'react'
import { createPortal } from 'react-dom'
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, FileText, Search } from 'lucide-react'
import type { ConnStatus } from '@shared/types'
import type { SessionUi } from '@/stores/sessionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useSplitStore } from '@/stores/splitStore'
import { cn } from '@/lib/utils'
import { isImeComposing } from '@/lib/ime'
import { useI18n } from '@/i18n'
import { STATUS_DOT, baseName, paneCountOf } from './constants'
import { SwitcherSnapshots } from './SwitcherSnapshots'

interface SwitchItem {
  kind: 'session' | 'editor' | 'log'
  id: string
  sessionId: string
  path: string | null
  title: string
  detail: string
  status: ConnStatus | null
  panes: number
  color: string | undefined
  active: boolean
}

/**
 * 标签切换器：标题栏里的下拉按钮 + 挂在 body 上的筛选面板。
 *
 * 面板必须 portal 到 body：标题栏整条是 drag-region，面板留在里面会被
 * 窗口拖拽吃掉鼠标事件，且会被标题栏的 overflow 裁掉。
 * 打开状态与快照名输入由本组件持有，组件常挂（不随条目数卸载）。
 */
export function TabSwitcher({
  tabs,
  activeOwner,
  connectionColorById
}: {
  /** 已按 MAX_TABS 截断的可见会话标签 */
  tabs: SessionUi[]
  activeOwner: string | null
  connectionColorById: Map<string, string | undefined>
}): React.JSX.Element {
  const { t } = useI18n()
  const setActive = useSessionStore((s) => s.setActive)
  const editorsByKey = useSftpStore((s) => s.editorsByKey)
  const activeEditorKey = useSftpStore((s) => s.activeEditorKey)
  const editorTabs = useSftpStore((s) => s.editorTabs)
  const activateEditorTab = useSftpStore((s) => s.activateEditorTab)
  const logsByKey = useSftpStore((s) => s.logsByKey)
  const logTabs = useSftpStore((s) => s.logTabs)
  const activeLogKey = useSftpStore((s) => s.activeLogKey)
  const activateLogTab = useSftpStore((s) => s.activateLogTab)
  const clearActiveWorkspaceFileTab = useSftpStore((s) => s.clearActiveWorkspaceFileTab)
  const trees = useSplitStore((s) => s.trees)

  const [switchOpen, setSwitchOpen] = useState(false)
  const [switchQuery, setSwitchQuery] = useState('')
  const [switchPos, setSwitchPos] = useState<{ top: number; right: number } | null>(null)
  const [snapshotName, setSnapshotName] = useState('')
  const switchRef = useRef<HTMLDivElement | null>(null)
  const switchPanelRef = useRef<HTMLDivElement | null>(null)

  const switchItems: SwitchItem[] = [
    ...tabs.map((s) => ({
      kind: 'session' as const,
      id: s.id,
      sessionId: s.id,
      path: null,
      title: s.title,
      detail: s.target,
      status: s.status,
      panes: paneCountOf(trees, s.id),
      color: connectionColorById.get(s.connectionId),
      active: s.id === activeOwner && activeEditorKey === null && activeLogKey === null
    })),
    ...editorTabs.map((tab) => {
      const key = `${tab.sessionId}\0${tab.path}`
      const editor = editorsByKey[key]
      return {
        kind: 'editor' as const,
        id: `__editor__:${tab.sessionId}:${tab.path}`,
        sessionId: tab.sessionId,
        path: tab.path,
        title: baseName(tab.path),
        detail: tab.path,
        status: null,
        panes: 1,
        color: undefined,
        active: activeEditorKey === key && editor !== undefined
      }
    }),
    ...logTabs.map((tab) => {
      const log = logsByKey[tab.key]
      return {
        kind: 'log' as const,
        id: `__log__:${tab.key}`,
        sessionId: tab.sessionId,
        path: tab.path,
        title: tab.name,
        detail: tab.path,
        status: null,
        panes: 1,
        color: undefined,
        active: activeLogKey === tab.key && log !== undefined
      }
    })
  ]
  const switchNeedle = switchQuery.trim().toLowerCase()
  const filteredSwitchItems = switchNeedle
    ? switchItems.filter(
        (item) =>
          item.title.toLowerCase().includes(switchNeedle) ||
          item.detail.toLowerCase().includes(switchNeedle)
      )
    : switchItems

  const selectSwitchItem = (item: SwitchItem): void => {
    if (item.kind === 'editor') {
      const key = `${item.sessionId}\0${item.path}`
      activateEditorTab(key)
    } else if (item.kind === 'log') {
      const key = `${item.sessionId}\0${item.path}`
      activateLogTab(key)
    } else {
      clearActiveWorkspaceFileTab()
      setActive(item.id)
    }
    setSwitchOpen(false)
    setSwitchQuery('')
  }

  useEffect(() => {
    if (!switchOpen) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (!switchRef.current?.contains(target) && !switchPanelRef.current?.contains(target)) {
        setSwitchOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSwitchOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [switchOpen])

  return (
    <>
      {switchItems.length >= 1 && (
        <div ref={switchRef} className="no-drag relative ml-0.5 self-center">
          <button
            type="button"
            className={cn('titlebar-btn h-6 w-6', switchOpen && 'bg-hover text-ink')}
            title={t('common.tab.switcher')}
            aria-label={t('common.tab.switcher')}
            aria-haspopup="menu"
            aria-expanded={switchOpen}
            onClick={() => {
              if (switchOpen) {
                setSwitchOpen(false)
                return
              }
              const rect = switchRef.current?.getBoundingClientRect()
              if (rect) {
                setSwitchPos({
                  top: rect.bottom + 4,
                  right: Math.max(8, window.innerWidth - rect.right)
                })
              }
              setSwitchQuery('')
              setSwitchOpen(true)
            }}
          >
            <ChevronDown size={14} />
          </button>
        </div>
      )}

      {switchOpen &&
        switchPos &&
        createPortal(
          <div
            ref={switchPanelRef}
            className="fixed z-70 w-72 rounded-md border border-edge bg-panel p-1.5 shadow-pop"
            style={{ top: switchPos.top, right: switchPos.right }}
          >
            <div className="flex h-7 items-center gap-1.5 rounded-sm border border-edge bg-app px-2">
              <Search size={11} className="shrink-0 text-ink-3" />
              <input
                autoFocus
                value={switchQuery}
                placeholder={t('common.tab.filterPlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-xs text-ink outline-hidden placeholder:text-ink-3"
                onChange={(e) => setSwitchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setSwitchOpen(false)
                  } else if (e.key === 'Enter' && filteredSwitchItems[0]) {
                    e.preventDefault()
                    selectSwitchItem(filteredSwitchItems[0])
                  }
                }}
              />
            </div>
            <div className="mt-1 max-h-72 overflow-auto">
              {filteredSwitchItems.length === 0 ? (
                <div className="px-2 py-4 text-center text-2xs text-ink-3">
                  {t('common.tab.noMatch')}
                </div>
              ) : (
                filteredSwitchItems.map((item) => (
                  <button
                    key={`${item.kind}:${item.id}`}
                    type="button"
                    className={cn(
                      'flex min-h-8 w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1 text-left transition-colors duration-150',
                      item.active ? 'bg-accent/10 text-ink' : 'text-ink-2 hover:bg-hover'
                    )}
                    onClick={() => selectSwitchItem(item)}
                  >
                    {item.color && (
                      <span
                        className="h-4 w-0.5 shrink-0 rounded-full"
                        style={{ background: item.color }}
                      />
                    )}
                    {item.kind === 'editor' ? (
                      <FileText size={11} className="shrink-0 text-ink-3" />
                    ) : (
                      <span
                        className={cn(
                          'h-1.5 w-1.5 shrink-0 rounded-full',
                          item.status ? STATUS_DOT[item.status] : 'bg-ink-3'
                        )}
                      />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium">{item.title}</span>
                      <span className="block truncate font-mono text-3xs text-ink-3">
                        {item.detail}
                      </span>
                    </span>
                    {item.kind === 'session' && (
                      <span className="shrink-0 text-3xs tabular-nums text-ink-3">
                        {t('common.tab.paneCount', { count: item.panes })}
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
            <SwitcherSnapshots
              snapshotName={snapshotName}
              setSnapshotName={setSnapshotName}
              onRestored={() => setSwitchOpen(false)}
            />
          </div>,
          document.body
        )}
    </>
  )
}
