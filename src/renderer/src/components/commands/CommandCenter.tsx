import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { ArrowDownUp, Clock3, Command as CommandIcon, Search, Sparkles, X } from 'lucide-react'
import type { Command } from '@shared/types'
import { useCommandStore } from '@/stores/commandStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUiStore } from '@/stores/uiStore'
import { runCommand } from '@/stores/executionStore'
import { useActiveEnv } from '@/stores/sessionStore'
import { sameScope, type Scope, type SortMode } from '@/lib/commandSearch'
import { ContextMenu, GlassSurface, useContextMenu } from '@/components/ui'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useI18n } from '@/i18n'
import { EMPTY_GROUPS, EMPTY_IDS } from './commandCenter/constants'
import { Hint, SortChip } from './commandCenter/Chips'
import { useCenterResults } from './commandCenter/useCenterResults'
import { handleCenterKeyDown } from './commandCenter/keyboard'
import { ScopeSidebar } from './commandCenter/ScopeSidebar'
import { WallView } from './commandCenter/WallView'
import { ResultList } from './commandCenter/ResultList'
import { buildCenterMenuItems, DeleteCommandDialog } from './commandCenter/CenterMenus'
import { useActiveSessionContext } from './useActiveSessionContext'

/**
 * 命令中心（Ctrl+K）—— 解决「命令多了以后只能靠翻列表找」的核心组件。
 *
 * 旧痛点：命令全塞在一个长列表里，搜索框默认收起，搜到还要在分组里滚；
 *        常用的那几条永远沉在末尾。
 *
 * 现在的结构：
 *   左 = 范围索引（全部 / 最近 / 最常用 / 已收藏 / 各分组，分组支持 a/b 层级）
 *   上 = 搜索（fuzzy，命中名字/命令/描述/分组，可高亮）
 *   下 = 结果列表（键盘 ↑↓ 导航、↵ 执行、Ctrl+↵ 编辑、Ctrl+D 收藏）
 *
 * 一切都可以只用键盘完成：Ctrl+K → 敲两个字母 → ↵。
 * 渲染零件与键盘逻辑拆在 ./commandCenter/ 下，这里只做状态与编排。
 */
export function CommandCenter({
  onEdit
}: {
  onEdit: (initial: Command | null, presetGroup?: string) => void
}): React.JSX.Element | null {
  const { lang, t } = useI18n()
  const open = useUiStore((s) => s.commandCenterOpen)
  const presetQuery = useUiStore((s) => s.commandCenterQuery)
  const close = useUiStore((s) => s.closeCommandCenter)

  const commands = useCommandStore((s) => s.commands)
  const togglePin = useCommandStore((s) => s.togglePin)

  const pinnedIds = useSettingsStore((s) => s.settings.pinnedCommandIds) ?? EMPTY_IDS
  const groupOrder = useSettingsStore((s) => s.settings.commandGroupOrder) ?? EMPTY_GROUPS
  const extraGroups = useSettingsStore((s) => s.settings.commandGroups) ?? EMPTY_GROUPS
  const savedSort = useSettingsStore((s) => s.settings.commandSort) ?? 'smart'
  const updateSettings = useSettingsStore((s) => s.update)
  /** 当前活动会话的连接类型；没有活动会话时 undefined，此时不过滤 */
  const env = useActiveEnv()
  const sessionContext = useActiveSessionContext()

  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<Scope>({ kind: 'all' })
  const [sort, setSort] = useState<SortMode>(savedSort)
  const [cursor, setCursor] = useState(0)
  const [confirmDelete, setConfirmDelete] = useState<Command | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  /** 首次挂载时跳过 scrollIntoView（浮层还在做 pop-in 动画，高度不可信） */
  const firstPaint = useRef(true)
  const menu = useContextMenu<Command>()
  const savedSortRef = useRef(savedSort)
  savedSortRef.current = savedSort

  // 每次打开都重置到「全部 + 空搜索 + 光标归零」，并聚焦输入框
  useEffect(() => {
    if (!open) return
    setQuery(presetQuery)
    setScope({ kind: 'all' })
    setSort(savedSortRef.current)
    setCursor(0)
    firstPaint.current = true
    // 等浮层挂载完成再聚焦，否则 autofocus 会被动画/重排吃掉
    const t = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => window.clearTimeout(t)
  }, [open, presetQuery])

  const { scopes, results, wallMode, wall, displayList, resultIndexById } = useCenterResults({
    commands,
    query,
    scope,
    sort,
    pinnedIds,
    groupOrder,
    extraGroups,
    env,
    sessionContext,
    lang
  })

  /** 结果集变化时把光标夹回合法范围（否则会指到不存在的行） */
  useEffect(() => {
    setCursor((c) => (displayList.length === 0 ? 0 : Math.min(c, displayList.length - 1)))
  }, [displayList.length])

  // 让选中项始终可见。首次挂载时跳过：此时 pop-in 动画还没跑完，
  // scrollIntoView 会按被压缩的高度算，把列表顶上挤掉一项。
  useEffect(() => {
    if (firstPaint.current) {
      firstPaint.current = false
      return
    }
    const el = listRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    el?.scrollIntoView({ block: 'nearest' })
  }, [cursor, displayList])

  /*
   * 命令中心之前只在容器上接 React onKeyDown：焦点一旦落到容器外（列表滚到底、
   * 用户点了空白处）Esc 就没人管，栈顶反而是底下的面板，一按 Esc 关错东西。
   * 入栈后统一由 stack 处理；容器自己的 onKeyDown 仍更早执行并 preventDefault，
   * 于是「正在输入时按 Esc」照旧只走容器那条路径，不会重复关。
   */
  useOverlayEscape(open, close)

  if (!open) return null

  const active = displayList[cursor]?.command ?? null

  /** 有变量/危险命令时由执行流水线自己弹变量框、确认框，这里统一交出去并收起 */
  const runAndClose = (c: Command): void => {
    runCommand(c)
    close()
  }

  const onKeyDown = (e: React.KeyboardEvent): void =>
    handleCenterKeyDown(e, {
      wallMode,
      displayList,
      active,
      scopes,
      scope,
      setCursor,
      setScope,
      onEditActive: (c) => {
        onEdit(c)
        close()
      },
      runActive: () => {
        if (active) runAndClose(active)
      },
      togglePin: (id) => void togglePin(id)
    })

  const activeScopeIdx = scopes.findIndex((s) => sameScope(s.scope, scope))

  /** 排序方式记住最后一次选择（下次打开沿用，存在 settings 里） */
  const pickSort = (next: SortMode): void => {
    setSort(next)
    setCursor(0)
    void updateSettings({ commandSort: next })
  }

  return (
    <>
      <div
        /*
         * z-(--z-dock)：必须低于自家菜单(--z-menu 50)、确认框(--z-peek 55)、
         * 输入弹窗(--z-prompt 57) 和命令编辑 Modal(--z-modal 40)，否则遮罩会把它们
         * 全压在底下 —— 右键菜单弹得出来却看不见，删除确认点不到。
         * 同时仍高于右侧面板层(--z-panel 30)。
         *
         * 遮罩用 scrim：原来写的是 bg-ink/45，而暗色下 --c-ink 是纯白，
         * 整个屏幕会被提亮成灰雾（浅色看着正常，暗色全毁）。
         */
        className="scrim z-(--z-dock) items-start justify-center pt-[12vh]"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) close()
        }}
      >
        <GlassSurface
          level="float"
          radius={2}
          className="flex max-h-[74vh] w-full max-w-[760px] animate-pop-in flex-col overflow-hidden rounded-lg border border-edge bg-panel shadow-pop"
          onKeyDown={onKeyDown}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-edge px-3 py-2">
            <Search size={14} className="shrink-0 text-ink-3" />
            <input
              ref={inputRef}
              className="h-7 min-w-0 flex-1 selectable bg-transparent text-sm text-ink outline-hidden placeholder:text-ink-3"
              placeholder={t('cmd.center.searchPlaceholder')}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setCursor(0)
              }}
            />
            {query && (
              <button
                className="btn-icon h-6 w-6 shrink-0"
                title={t('cmd.center.clearSearch')}
                onClick={() => {
                  setQuery('')
                  inputRef.current?.focus()
                }}
              >
                <X size={12} />
              </button>
            )}
            <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-edge-soft p-0.5">
              <SortChip
                active={sort === 'smart'}
                label={t('cmd.sort.smart')}
                icon={<Sparkles size={11} />}
                onClick={() => pickSort('smart')}
              />
              <SortChip
                active={sort === 'recent'}
                label={t('cmd.sort.recent')}
                icon={<Clock3 size={11} />}
                onClick={() => pickSort('recent')}
              />
              <SortChip
                active={sort === 'frequent'}
                label={t('cmd.sort.frequent')}
                icon={<ArrowDownUp size={11} />}
                onClick={() => pickSort('frequent')}
              />
            </div>
          </div>

          <div className="flex min-h-0 flex-1">
            {/*
             * ---------- 左：范围索引 ----------
             */}
            <ScopeSidebar
              scopes={scopes}
              scope={scope}
              onPick={(next) => {
                setScope(next)
                setCursor(0)
              }}
              onNew={() => {
                onEdit(null, scope.kind === 'group' ? scope.group : undefined)
                close()
              }}
            />

            {/*
             * ---------- 右：结果 ----------
             */}
            <div
              ref={listRef}
              data-testid="command-center-list"
              className="scroll-thin min-w-0 flex-1 overflow-y-auto p-1.5"
            >
              {displayList.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 py-10 text-center">
                  <CommandIcon size={22} className="text-ink-3/60" />
                  <div className="text-xs font-medium text-ink-2">
                    {query ? t('cmd.center.noMatch', { query }) : t('cmd.center.emptyScope')}
                  </div>
                  <div className="text-2xs leading-relaxed text-ink-3">
                    {query ? t('cmd.center.noMatchHint') : t('cmd.center.emptyScopeHint')}
                  </div>
                </div>
              ) : wallMode ? (
                <WallView
                  wall={wall}
                  resultIndexById={resultIndexById}
                  cursor={cursor}
                  pinnedIds={pinnedIds}
                  onHover={setCursor}
                  onRun={runAndClose}
                  onContextMenu={menu.openMenu}
                  onTogglePin={(id) => void togglePin(id)}
                />
              ) : (
                <ResultList
                  results={results}
                  cursor={cursor}
                  pinnedIds={pinnedIds}
                  onHover={setCursor}
                  onRun={runAndClose}
                  onContextMenu={menu.openMenu}
                  onTogglePin={(id) => void togglePin(id)}
                />
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-3 border-t border-edge-soft bg-app/40 px-3 py-1.5 text-2xs text-ink-3">
            <Hint keys={wallMode ? '↑ ↓ ← →' : '↑ ↓'} label={t('cmd.center.hintSelect')} />
            <Hint keys="↵" label={t('cmd.center.hintRun')} />
            <Hint keys="Ctrl+↵" label={t('cmd.center.hintEdit')} />
            <Hint keys="Tab" label={t('cmd.center.hintScope')} />
            <Hint keys="Ctrl+D" label={t('cmd.center.hintPin')} />
            <span className="ml-auto font-mono">
              {activeScopeIdx >= 0 ? scopes[activeScopeIdx]?.label : t('cmd.scope.all')} ·{' '}
              {displayList.length}
              {wallMode && <span className="ml-1 text-ink-3/60">{t('cmd.center.wallBadge')}</span>}
            </span>
          </div>
        </GlassSurface>
      </div>

      {menu.menu && (
        <ContextMenu
          x={menu.menu.x}
          y={menu.menu.y}
          items={buildCenterMenuItems(menu.menu.target, {
            t,
            pinned: pinnedIds.includes(menu.menu.target.id),
            onRun: runAndClose,
            onEdit,
            onTogglePin: (id) => void togglePin(id),
            onDelete: setConfirmDelete
          })}
          onClose={menu.closeMenu}
        />
      )}

      <DeleteCommandDialog target={confirmDelete} onClose={() => setConfirmDelete(null)} />
    </>
  )
}
