import type * as React from 'react'
import { useState } from 'react'
import type { Command } from '@shared/types'
import { useCommandStore } from '@/stores/commandStore'
import { useUiStore } from '@/stores/uiStore'
import { runCommand } from '@/stores/executionStore'
import { useActiveEnv } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { cn } from '@/lib/utils'
import type { Scope, SortMode } from '@/lib/commandSearch'
import { wallStep, wrapIndex } from '@/lib/commandWall'
import { ContextMenu, useContextMenu } from '@/components/ui'
import { isImeComposing } from '@/lib/ime'
import { useI18n } from '@/i18n'
import { useWallColumns } from './commandPanel/useWallColumns'
import { usePanelResults } from './commandPanel/usePanelResults'
import { useGroupOrdering } from './commandPanel/useGroupOrdering'
import { buildCommandMenuItems, buildGroupMenuItems, buildMoreMenuItems } from './commandPanel/menus'
import { PanelFilters, PanelHead, PanelSearch } from './commandPanel/PanelHeader'
import { PanelEmpty, PanelFooter } from './commandPanel/PanelChrome'
import { GroupSection } from './commandPanel/GroupSection'
import { CardGrid } from './commandPanel/CardGrid'
import { PanelDialogs } from './commandPanel/PanelDialogs'
import { useActiveSessionContext } from './useActiveSessionContext'

const EMPTY_IDS: string[] = []

/**
 * 常用命令面板（侧栏 / 底栏两种排布）：
 * - 搜索框常驻（旧版默认收起，等于逼着用户先点一次放大镜）
 * - 顶部一行筛选 chip：全部 / 收藏 / 最近，再叠一个排序切换
 * - 单击执行（变量 -> 危险确认 -> 发送）；命令项可拖到终端区执行
 * - 组内拖拽排序、分组拖拽换序、右键菜单保留原有全部动作
 * - 想要更大的检索界面按 Ctrl+K 打开命令中心
 * 渲染零件、派生数据与菜单拆在 ./commandPanel/ 下，这里只保留状态与编排。
 */

export function CommandPanel({
  onEdit,
  layout = 'vertical',
  onCollapse
}: {
  /** presetGroup：新建命令时预填的分组 */
  onEdit: (initial: Command | null, presetGroup?: string) => void
  /** vertical = 右侧栏；horizontal = 底部横条（分组横向排列） */
  layout?: 'vertical' | 'horizontal'
  /** 头部「折叠」按钮回调；不传则不显示该按钮 */
  onCollapse?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const horizontal = layout === 'horizontal'
  const commands = useCommandStore((s) => s.commands)
  const keyword = useCommandStore((s) => s.keyword)
  const setKeyword = useCommandStore((s) => s.setKeyword)
  const collapsed = useCommandStore((s) => s.collapsed)
  const toggleGroup = useCommandStore((s) => s.toggleGroup)
  const save = useCommandStore((s) => s.save)
  const reorder = useCommandStore((s) => s.reorder)
  const exportJson = useCommandStore((s) => s.exportJson)
  const togglePin = useCommandStore((s) => s.togglePin)

  const extraGroups = useSettingsStore((s) => s.settings.commandGroups)
  const groupOrder = useSettingsStore((s) => s.settings.commandGroupOrder)
  // undefined 时回退到模块级空数组，保证引用稳定（见 EMPTY_IDS 注释）
  const pinnedIds = useSettingsStore((s) => s.settings.pinnedCommandIds) ?? EMPTY_IDS
  /**
   * 当前活动会话的连接类型：串口会话里要把「只能在完整 Linux 上跑」的命令滤掉。
   * 没有活动会话时是 undefined，此时不过滤 —— 空面板比过滤后只剩几条更糟。
   */
  const env = useActiveEnv()
  const sessionContext = useActiveSessionContext()
  const setGroupOrder = useCommandStore((s) => s.setGroupOrder)
  const openCommandCenter = useUiStore((s) => s.openCommandCenter)

  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Command | null>(null)
  const [pendingDeleteGroup, setPendingDeleteGroup] = useState<string | null>(null)
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null)
  const [newGroupDialog, setNewGroupDialog] = useState(false)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  /** 面板内筛选范围：虚拟范围（收藏/最近）或某个分组 */
  const [scope, setScope] = useState<Scope>({ kind: 'all' })
  /** 排序：默认智能（命中度 + 热度） */
  const [sort, setSort] = useState<SortMode>('smart')
  const [cursor, setCursor] = useState(0)
  const { menu, openMenu, closeMenu } = useContextMenu<Command>()
  const moreMenu = useContextMenu<'more'>()
  const groupMenu = useContextMenu<string>()

  const searching = keyword.trim().length > 0
  const filtered = scope.kind !== 'all' || searching || sort !== 'smart'

  const { wallRef, cols } = useWallColumns()

  const { hitInfo, groups, flat, flatIndexById, pinnedSet, contextMatchedSet, visibleCount } =
    usePanelResults({
      commands,
      keyword,
      scope,
      sort,
      pinnedIds,
      env,
      sessionContext,
      extraGroups,
      groupOrder,
      collapsed,
      searching,
      filtered
    })
  const activeItem = flat[Math.min(cursor, Math.max(0, flat.length - 1))] ?? null

  /* ---------- 分组排序 ---------- */
  const ordering = useGroupOrdering({ commands, extraGroups, groupOrder, horizontal, setGroupOrder })

  const pickSort = (next: SortMode): void => {
    setSort(next)
    setCursor(0)
  }

  /** 组内拖拽排序：只动本组，其他组位置不变 */
  const handleDropInGroup = (group: string, targetId: string, draggedId: string): void => {
    const g = groups.find((x) => x.group === group)
    if (!g) return
    const groupIds = g.items.map((i) => i.id)
    const from = groupIds.indexOf(draggedId)
    const to = groupIds.indexOf(targetId)
    if (from < 0 || to < 0 || from === to) return

    const nextGroupIds = [...groupIds]
    const [moved] = nextGroupIds.splice(from, 1)
    nextGroupIds.splice(to, 0, moved)

    // 替换全局顺序中该组的位置
    const globalIds = commands.map((c) => c.id)
    const slots = globalIds
      .map((id, idx) => ({ id, idx }))
      .filter((p) => groupIds.includes(p.id))
    slots.forEach((slot, i) => {
      globalIds[slot.idx] = nextGroupIds[i]
    })
    void reorder(globalIds)
  }

  const duplicate = async (c: Command): Promise<void> => {
    await save({
      name: t('cmd.panel.copySuffix', { name: c.name }),
      command: c.command,
      description: c.description,
      group: c.group,
      icon: c.icon,
      color: c.color,
      confirmRequired: c.confirmRequired,
      envs: c.envs,
      contextMatch: c.contextMatch,
      steps: c.steps,
      variables: c.variables
    })
  }

  /**
   * 键盘导航：方向键选、↵ 执行、Ctrl+↵ 编辑、Esc 清空搜索。
   *
   * ↑↓ 走一行，步长 = 实际列数（cols 由容器宽度算出，见 lib/commandWall.ts）；
   * ←→ 走一格。步长写死过 3，列数一变光标就跳错位置。
   */
  const onKeyDown = (e: React.KeyboardEvent): void => {
    // 输入法组合态：Enter 是确认候选词，不是「执行」。事件从搜索框冒泡上来，必须在这里挡。
    if (isImeComposing(e)) return
    if (e.key === 'Escape') {
      if (searching) {
        setKeyword('')
        setScope({ kind: 'all' })
      }
      return
    }
    const step = wallStep(e.key, cols)
    if (step !== 0) {
      e.preventDefault()
      if (flat.length === 0) return
      setCursor((c) => wrapIndex(c, step, flat.length))
      return
    }
    if (e.key === 'Enter' && activeItem) {
      e.preventDefault()
      if (e.ctrlKey || e.metaKey) onEdit(activeItem)
      else runCommand(activeItem)
    }
  }

  return (
    <div className="flex h-full flex-col" onKeyDown={onKeyDown} data-testid="command-panel">
      <PanelHead
        visibleCount={visibleCount}
        horizontal={horizontal}
        onOpenCenter={() => openCommandCenter(keyword)}
        onNew={() => onEdit(null)}
        onMore={(e) => moreMenu.openMenu(e, 'more')}
        onCollapse={onCollapse}
      />

      <PanelSearch
        keyword={keyword}
        horizontal={horizontal}
        onChange={(next) => {
          setKeyword(next)
          setCursor(0)
        }}
        onClear={() => setKeyword('')}
        onArrowDown={() => {
          if (flat.length > 0) setCursor(0)
        }}
        onEnter={() => {
          if (activeItem) runCommand(activeItem)
        }}
      />

      <PanelFilters
        scope={scope}
        sort={sort}
        onPickScope={(next) => {
          setScope(next)
          setCursor(0)
        }}
        onPickSort={pickSort}
      />

      <div
        ref={wallRef}
        className={cn(
          'scroll-thin min-h-0 flex-1 pb-1',
          horizontal ? 'flex gap-2 overflow-x-auto px-2 pt-0.5' : 'overflow-y-auto px-2'
        )}
      >
        {groups.length === 0 && (
          <PanelEmpty
            horizontal={horizontal}
            commandCount={commands.length}
            visibleCount={visibleCount}
            searching={searching}
            onOpenCenter={() => openCommandCenter(keyword)}
          />
        )}

        {groups.map(({ group, items, contextMatched }) => (
          <GroupSection
            key={group}
            group={group}
            count={items.length}
            contextMatched={contextMatched}
            horizontal={horizontal}
            searching={searching}
            isCollapsed={collapsed[group] && !searching && scope.kind === 'all'}
            dragGroup={ordering.dragGroup}
            groupDrop={ordering.groupDrop}
            onGroupDragOver={ordering.handleGroupDragOver}
            onGroupDrop={ordering.handleGroupDrop}
            onGroupDragStart={ordering.onGroupDragStart}
            onGroupDragEnd={ordering.onGroupDragEnd}
            onGroupContextMenu={groupMenu.openMenu}
            onToggle={toggleGroup}
            onNewInGroup={(g) => onEdit(null, g)}
            onRename={setRenamingGroup}
            onDelete={setPendingDeleteGroup}
          >
            <CardGrid
              group={group}
              items={items}
              cols={cols}
              cursor={cursor}
              searching={searching}
              flatIndexById={flatIndexById}
              pinnedSet={pinnedSet}
              contextMatchedSet={contextMatchedSet}
              hitInfo={hitInfo}
              dragId={dragId}
              overId={overId}
              setCursor={setCursor}
              setDragId={setDragId}
              setOverId={setOverId}
              onEdit={onEdit}
              onTogglePin={(id) => void togglePin(id)}
              onContextMenu={openMenu}
              onDropInGroup={handleDropInGroup}
            />
          </GroupSection>
        ))}
      </div>

      {!horizontal && (
        <PanelFooter scope={scope} onOpenCenter={() => openCommandCenter(keyword)} />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={buildCommandMenuItems(menu.target, {
            t,
            pinned: pinnedIds.includes(menu.target.id),
            onRun: runCommand,
            onEdit,
            onTogglePin: (id) => void togglePin(id),
            onDuplicate: (c) => void duplicate(c),
            onFindInCenter: openCommandCenter,
            onDelete: setPendingDelete
          })}
          onClose={closeMenu}
        />
      )}

      {moreMenu.menu && (
        <ContextMenu
          x={moreMenu.menu.x}
          y={moreMenu.menu.y}
          items={buildMoreMenuItems({
            t,
            onNewGroup: () => setNewGroupDialog(true),
            onImport: () => setImportDialogOpen(true),
            onExport: () => void exportJson(),
            onOpenCenter: () => openCommandCenter(keyword)
          })}
          onClose={moreMenu.closeMenu}
        />
      )}

      {groupMenu.menu && (
        <ContextMenu
          x={groupMenu.menu.x}
          y={groupMenu.menu.y}
          items={buildGroupMenuItems(groupMenu.menu.target, {
            t,
            allGroupNames: ordering.allGroupNames,
            moveGroupTo: ordering.moveGroupTo,
            onFilterOnly: (group) => {
              setScope({ kind: 'group', group })
              setCursor(0)
            },
            onNewInGroup: (group) => onEdit(null, group),
            onRename: setRenamingGroup,
            onDelete: setPendingDeleteGroup
          })}
          onClose={groupMenu.closeMenu}
        />
      )}

      <PanelDialogs
        newGroupOpen={newGroupDialog}
        onCloseNewGroup={() => setNewGroupDialog(false)}
        importOpen={importDialogOpen}
        onCloseImport={() => setImportDialogOpen(false)}
        renamingGroup={renamingGroup}
        onCloseRename={() => setRenamingGroup(null)}
        pendingDeleteGroup={pendingDeleteGroup}
        onCloseDeleteGroup={() => setPendingDeleteGroup(null)}
        pendingDelete={pendingDelete}
        onCloseDelete={() => setPendingDelete(null)}
      />
    </div>
  )
}
