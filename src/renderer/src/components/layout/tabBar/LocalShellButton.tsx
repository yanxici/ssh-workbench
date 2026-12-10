import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Loader2, Terminal } from 'lucide-react'
import type { LocalShellInfo } from '@shared/types'
import { useSessionStore } from '@/stores/sessionStore'
import { call } from '@/lib/ipc'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'

/**
 * 本地终端启动器：左侧大按钮直接开默认 Shell，右侧小下拉按钮列出本机可用 Shell。
 *
 * 为什么拆成独立组件：
 * - TabBar.tsx 本身已 252 行，加这块逻辑（下拉菜单 + 状态管理）会逼近 480 行红线。
 * - 本地终端与 SSH 标签是并列关系，拆出来让 TabBar 只做编排。
 */
export function LocalShellButton(): React.JSX.Element {
  const { t } = useI18n()
  const openLocal = useSessionStore((s) => s.openLocal)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [shells, setShells] = useState<LocalShellInfo[]>([])
  const [loading, setLoading] = useState(false)
  const dropRef = useRef<HTMLDivElement>(null)

  /*
   * 点击下拉按钮时才去拉列表（避免每次渲染都调 IPC）。
   * 拉到空列表时仍显示下拉：用户可以看到「暂无可用 Shell」提示，
   * 而不是按钮点了没反应。
   */
  const toggleDropdown = (): void => {
    if (!dropdownOpen && shells.length === 0) {
      setLoading(true)
      void call(window.api.session.listLocalShells(), {
        errorTitle: t('term.local.listFailed')
      }).then((list) => {
        if (list) setShells(list)
        setLoading(false)
      })
    }
    setDropdownOpen((prev) => !prev)
  }

  /*
   * 点击外部关闭下拉菜单
   */
  useEffect(() => {
    if (!dropdownOpen) return
    const handleClickOutside = (e: MouseEvent): void => {
      if (dropRef.current && !dropRef.current.contains(e.target as Node)) {
        setDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [dropdownOpen])

  /*
   * Esc 关闭下拉
   */
  useEffect(() => {
    if (!dropdownOpen) return
    const handleEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setDropdownOpen(false)
      }
    }
    document.addEventListener('keydown', handleEsc)
    return () => document.removeEventListener('keydown', handleEsc)
  }, [dropdownOpen])

  return (
    <div ref={dropRef} className="no-drag relative flex shrink-0 items-center gap-px self-center">
      <button
        className="titlebar-btn h-6 rounded-r-none px-1.5"
        title={t('term.local.openDefault')}
        onClick={() => {
          void openLocal()
        }}
      >
        <Terminal size={14} />
      </button>

      <button
        className="titlebar-btn h-6 w-5 rounded-l-none border-l border-edge/50 px-0"
        title={t('term.local.selectShell')}
        onClick={toggleDropdown}
      >
        <ChevronDown size={11} />
      </button>

      {dropdownOpen && (
        <div className="absolute left-0 top-[calc(100%+4px)] z-50 min-w-[180px] animate-pop-in rounded-lg border border-edge bg-panel shadow-pop">
          {loading ? (
            <div className="flex items-center justify-center gap-2 px-3 py-2.5 text-xs text-ink-3">
              <Loader2 size={12} className="animate-spin" />
              <span>{t('term.local.loading')}</span>
            </div>
          ) : shells.length === 0 ? (
            <div className="px-3 py-2.5 text-xs text-ink-3">{t('term.local.noShells')}</div>
          ) : (
            <div className="p-1">
              {shells.map((shell) => (
                <button
                  key={shell.id}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors duration-150',
                    'hover:bg-hover hover:text-ink',
                    'text-ink-2'
                  )}
                  onClick={() => {
                    void openLocal(shell.id)
                    setDropdownOpen(false)
                  }}
                >
                  <Terminal size={12} className="shrink-0 text-ink-3" />
                  <span className="min-w-0 flex-1 truncate">{shell.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
