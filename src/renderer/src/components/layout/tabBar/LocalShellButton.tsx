import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Loader2, Terminal } from 'lucide-react'
import type { LocalShellInfo } from '@shared/types'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { AUTO_SHELL, normalizeDefaultShell } from '@/lib/localShellPrefs'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'

/**
 * 本地终端启动器：左侧大按钮直接开默认 Shell，右侧小下拉按钮列出本机可用 Shell。
 *
 * 为什么拆成独立组件：
 * - TabBar.tsx 本身已 252 行，加这块逻辑（下拉菜单 + 状态管理）会逼近 480 行红线。
 * - 本地终端与 SSH 标签是并列关系，拆出来让 TabBar 只做编排。
 *
 * 主按钮刻意不看当前激活标签：它就是「按设置开一个新的」，沿用当前 Shell / 目录
 * 交给分屏、标签右键「新终端」和 Ctrl+Shift+T，两种意图各有入口，不互相猜。
 */
export function LocalShellButton(): React.JSX.Element {
  const { t } = useI18n()
  const openLocal = useSessionStore((s) => s.openLocal)
  const terminal = useSettingsStore((s) => s.settings.terminal)
  const defaultShell = normalizeDefaultShell(terminal.defaultShell)
  const showPicker = terminal.showShellPicker !== false
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [shells, setShells] = useState<LocalShellInfo[]>([])
  const [loading, setLoading] = useState(false)
  const dropRef = useRef<HTMLDivElement>(null)

  /*
   * 点击下拉按钮时才去拉列表（避免每次渲染都调 IPC）。
   * 拉到空列表时仍显示下拉：用户可以看到「暂无可用 Shell」提示，
   * 而不是按钮点了没反应。
   * showPicker 关闭时关闭下拉并阻止打开。
   */
  const toggleDropdown = (): void => {
    if (!showPicker) return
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
   * showPicker 关闭时立刻关闭下拉
   */
  useEffect(() => {
    if (!showPicker && dropdownOpen) setDropdownOpen(false)
  }, [showPicker, dropdownOpen])

  /*
   * settingsStore.update 失败时只是不更新 store、不抛也不提示，
   * 所以写完回读一次：没落上就告诉用户，别让「设为默认」看起来点了没反应。
   */
  const setDefault = async (id: string): Promise<void> => {
    const { update } = useSettingsStore.getState()
    try {
      const latest = useSettingsStore.getState().settings.terminal
      await update({ terminal: { ...latest, defaultShell: id } })
    } catch {
      /* 落到下面的回读判定 */
    }
    const saved = normalizeDefaultShell(useSettingsStore.getState().settings.terminal.defaultShell)
    if (saved !== id) {
      useToastStore.getState().push({ kind: 'error', title: t('term.local.setDefaultFailed') })
    }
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

  /*
   * 「自动检测」项点开的是探测到的第一个 Shell：openLocal('auto') 会被主进程
   * 换成设置里的默认 Shell，与这一项字面意思不符。起始目录不传，走设置默认。
   */
  const rows: Array<{ id: string; label: string; openId?: string }> = [
    { id: AUTO_SHELL, label: t('term.local.auto'), openId: shells[0]?.id },
    ...shells.map((s) => ({ id: s.id, label: s.label, openId: s.id }))
  ]

  return (
    <div ref={dropRef} className="no-drag relative flex shrink-0 items-center gap-px self-center">
      <button
        className={cn(
          'titlebar-btn h-6 px-1.5',
          showPicker ? 'rounded-r-none' : 'rounded-md'
        )}
        title={t('term.local.openDefault')}
        onClick={() => {
          void openLocal()
        }}
      >
        <Terminal size={14} />
      </button>

      {showPicker && (
        <button
          className="titlebar-btn h-6 w-5 rounded-l-none border-l border-edge/50 px-0"
          title={t('term.local.selectShell')}
          onClick={toggleDropdown}
        >
          <ChevronDown size={11} />
        </button>
      )}

      {showPicker && dropdownOpen && (
        <div className="absolute left-0 top-[calc(100%+4px)] z-(--z-menu) min-w-[220px] animate-pop-in rounded-lg border border-edge bg-panel shadow-pop glass-menu-dropdown">
          {loading ? (
            <div className="flex items-center justify-center gap-2 px-3 py-2.5 text-xs text-ink-3">
              <Loader2 size={12} className="animate-spin" />
              <span>{t('term.local.loading')}</span>
            </div>
          ) : shells.length === 0 ? (
            <div className="px-3 py-2.5 text-xs text-ink-3">{t('term.local.noShells')}</div>
          ) : (
            <div className="p-1">
              {rows.map((row) => {
                const isDefault = row.id === defaultShell
                return (
                  <div
                    key={row.id}
                    className="group flex items-center gap-1 rounded-md transition-colors duration-fast hover:bg-hover"
                  >
                    <button
                      className={cn(
                        'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs',
                        'text-ink-2 hover:text-ink'
                      )}
                      onClick={() => {
                        void openLocal(row.openId)
                        setDropdownOpen(false)
                      }}
                    >
                      <Terminal size={12} className="shrink-0 text-ink-3" />
                      <span className="min-w-0 flex-1 truncate">{row.label}</span>
                    </button>
                    {isDefault ? (
                      <span className="mr-2 shrink-0 text-2xs text-accent">
                        {t('term.local.isDefault')}
                      </span>
                    ) : (
                      <button
                        className={cn(
                          'mr-1 shrink-0 rounded px-1.5 py-0.5 text-2xs text-ink-3',
                          'opacity-0 transition-opacity duration-fast hover:text-ink',
                          'focus-visible:opacity-100 group-hover:opacity-100'
                        )}
                        onClick={() => void setDefault(row.id)}
                      >
                        {t('term.local.setDefault')}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
