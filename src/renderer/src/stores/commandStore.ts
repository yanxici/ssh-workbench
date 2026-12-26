import { create } from 'zustand'
import type { Command, CommandInput, ConnKind } from '@shared/types'
import { appliesTo } from '@shared/commandEnv'
import { call } from '@/lib/ipc'
import { sortGroupNames } from '@/lib/groupOrder'
import { prioritizeGroupsByContext, type SessionContext } from '@/lib/commandContext'
import { searchCommands } from '@/lib/commandSearch'
import { tNow } from '@/i18n/core'
/*
 * 默认分组是数据键，不是文案：必须用与主进程落库一致的常量，
 * 不能取当前语言的译文（英文界面下 tNow 返回 'Default'，与库里存的
 * '默认' 分成两个组，左侧索引点进去还会显示「没有命令」）。
 */
import { DEFAULT_COMMAND_GROUP } from '@shared/defaultGroups'
import { useToastStore } from './toastStore'
import { useSettingsStore } from './settingsStore'

/** 手动新建的分组（设置中持久化） */
function savedGroups(): string[] {
  return useSettingsStore.getState().settings.commandGroups ?? []
}

/** 分组自定义顺序（设置中持久化） */
function savedOrder(): string[] {
  return useSettingsStore.getState().settings.commandGroupOrder ?? []
}

/** 收藏（置顶）的命令 id，持久化在设置里 */
function savedPinned(): string[] {
  return useSettingsStore.getState().settings.pinnedCommandIds ?? []
}

/** 保存分组顺序：先本地生效（拖拽无延迟），再落盘 */
async function writeOrder(order: string[]): Promise<void> {
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, commandGroupOrder: order } }))
  await useSettingsStore.getState().update({ commandGroupOrder: order })
}

interface CommandState {
  commands: Command[]
  loaded: boolean
  keyword: string
  /** 分组折叠状态，key = 分组名 */
  collapsed: Record<string, boolean>

  load: () => Promise<void>
  save: (input: CommandInput) => Promise<Command | null>
  /** @returns 是否真的删掉了（false = IPC 失败，调用方不要弹成功提示） */
  remove: (id: string) => Promise<boolean>
  reorder: (orderedIds: string[]) => Promise<void>
  importJson: (mode: 'merge' | 'replace') => Promise<boolean>
  exportJson: () => Promise<void>
  setKeyword: (kw: string) => void
  toggleGroup: (group: string) => void
  /** 新建空分组（持久化在设置里，没有命令也会显示） */
  createGroup: (name: string) => Promise<boolean>
  renameGroup: (oldName: string, newName: string) => Promise<void>
  /** 删除分组及其全部命令，返回删除的命令数（失败返回 null） */
  deleteGroup: (group: string) => Promise<number | null>
  /** 保存分组显示顺序（完整的分组名数组） */
  setGroupOrder: (order: string[]) => Promise<void>
  bumpUseCount: (id: string) => void
  /** 收藏 / 取消收藏（持久化在 settings.pinnedCommandIds） */
  togglePin: (id: string) => Promise<void>
}

export const useCommandStore = create<CommandState>()((set, get) => ({
  commands: [],
  loaded: false,
  keyword: '',
  collapsed: {},

  load: async () => {
    const list = await call(window.api.command.list(), { silent: true })
    const commands = [...(list ?? [])].sort((a, b) => a.sortOrder - b.sortOrder)
    set({ commands, loaded: true })
  },

  save: async (input) => {
    const saved = await call(window.api.command.save(input), { errorTitle: tNow('cmd.error.save') })
    if (saved) await get().load()
    return saved
  },

  remove: async (id) => {
    const res = await call(window.api.command.remove(id), { errorTitle: tNow('cmd.error.remove') })
    if (res === null) return false
    set((s) => ({ commands: s.commands.filter((c) => c.id !== id) }))
    return true
  },

  reorder: async (orderedIds) => {
    // 乐观更新本地顺序，随后落盘
    set((s) => {
      const orderMap = new Map(orderedIds.map((id, i) => [id, i]))
      const next = s.commands.map((c) => {
        const order = orderMap.get(c.id)
        return order === undefined ? c : { ...c, sortOrder: order }
      })
      next.sort((a, b) => a.sortOrder - b.sortOrder)
      return { commands: next }
    })
    await call(window.api.command.reorder(orderedIds), { silent: true })
  },

  importJson: async (mode) => {
    const res = await call(window.api.command.import(mode), { errorTitle: tNow('cmd.error.import') })
    if (!res || res.canceled) return false
    await get().load()
    if (mode === 'replace') {
      const validIds = new Set(get().commands.map((command) => command.id))
      const currentPinned = savedPinned()
      const nextPinned = currentPinned.filter((id) => validIds.has(id))
      if (nextPinned.length !== currentPinned.length) {
        useSettingsStore.setState((s) => ({
          settings: { ...s.settings, pinnedCommandIds: nextPinned }
        }))
        await useSettingsStore.getState().update({ pinnedCommandIds: nextPinned })
      }
    }
    useToastStore.getState().push({
      kind: 'success',
      title:
        mode === 'replace'
          ? tNow('cmd.toast.importReplaced', { count: res.imported })
          : tNow('cmd.toast.importDone', { count: res.imported }),
      detail: res.skipped > 0 ? tNow('cmd.toast.importSkipped', { count: res.skipped }) : undefined
    })
    return true
  },

  exportJson: async () => {
    const res = await call(window.api.command.export(), { errorTitle: tNow('cmd.error.export') })
    if (!res || res.canceled) return
    useToastStore.getState().push({
      kind: 'success',
      title: tNow('cmd.toast.exportDone', { count: res.count }),
      detail: res.path
    })
  },

  setKeyword: (keyword) => set({ keyword }),

  toggleGroup: (group) =>
    set((s) => ({ collapsed: { ...s.collapsed, [group]: !s.collapsed[group] } })),

  createGroup: async (name) => {
    const g = name.trim()
    if (!g) return false
    const exists =
      get().commands.some((c) => (c.group || DEFAULT_COMMAND_GROUP) === g) ||
      savedGroups().includes(g)
    if (exists) {
      useToastStore.getState().push({ kind: 'warning', title: tNow('cmd.toast.groupExists', { group: g }) })
      return false
    }
    await useSettingsStore.getState().update({ commandGroups: [...savedGroups(), g] })
    return true
  },

  renameGroup: async (oldName, newName) => {
    const g = newName.trim()
    if (!g || g === oldName) return
    // 主进程一次读改写完成，避免逐条保存
    const moved = await call(window.api.command.renameGroup(oldName, g), {
      errorTitle: tNow('cmd.error.renameGroup')
    })
    if (moved === null) return
    const groups = savedGroups()
    if (groups.includes(oldName) || groups.includes(g)) {
      const next = [...new Set(groups.map((x) => (x === oldName ? g : x)))]
      await useSettingsStore.getState().update({ commandGroups: next })
    }
    // 排序位置随名称一起迁移（改名后不跑到末尾）
    const order = savedOrder()
    if (order.includes(oldName)) {
      await writeOrder([...new Set(order.map((x) => (x === oldName ? g : x)))])
    }
    set((s) => {
      const collapsed = { ...s.collapsed }
      if (oldName in collapsed) {
        collapsed[g] = collapsed[oldName]
        delete collapsed[oldName]
      }
      return { collapsed }
    })
    await get().load()
  },

  deleteGroup: async (group) => {
    const removed = await call(window.api.command.deleteGroup(group), {
      errorTitle: tNow('cmd.error.deleteGroup')
    })
    if (removed === null) return null
    if (savedGroups().includes(group)) {
      await useSettingsStore
        .getState()
        .update({ commandGroups: savedGroups().filter((x) => x !== group) })
    }
    if (savedOrder().includes(group)) {
      await writeOrder(savedOrder().filter((x) => x !== group))
    }
    await get().load()
    return removed
  },

  setGroupOrder: async (order) => {
    await writeOrder([...new Set(order.filter(Boolean))])
  },

  /** 执行后本地自增计数（不等待落盘刷新，体感即时） */
  bumpUseCount: (id) =>
    set((s) => ({
      commands: s.commands.map((c) =>
        c.id === id ? { ...c, useCount: c.useCount + 1, lastUsedAt: Date.now() } : c
      )
    })),

  /**
   * 收藏：写进 settings.pinnedCommandIds。
   * 设置走主进程串行读改写，所以先本地乐观更新再落盘（与分组顺序同一套路），
   * 否则点击后要等一次 IPC 往返才会亮起星标。
   */
  togglePin: async (id) => {
    const cur = savedPinned()
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, pinnedCommandIds: next } }))
    await useSettingsStore.getState().update({ pinnedCommandIds: next })
  }
}))

export interface CommandGroup {
  group: string
  items: Command[]
  /** 是否包含命中当前活跃会话上下文的命令 */
  contextMatched?: boolean
}

/**
 * 过滤 + 分组（组内保持 sortOrder）。
 * extraGroups 为手动新建的分组，无关键字时空分组也显示；
 * groupOrder 为自定义分组顺序，未列出的分组排在后面按名称排列。
 * 传入 sessionContext 时，命中当前活跃会话的分组与组内命令自动上浮置顶。
 */
export function groupCommands(
  commands: Command[],
  keyword: string,
  extraGroups: string[] = [],
  groupOrder: string[] = [],
  env?: ConnKind,
  sessionContext?: SessionContext | null
): CommandGroup[] {
  const kw = keyword.trim()
  if (!kw) {
    const map = new Map<string, Command[]>()
    for (const c of commands) {
      if (!appliesTo(c, env)) continue
      const key = c.group || DEFAULT_COMMAND_GROUP
      const list = map.get(key)
      if (list) list.push(c)
      else map.set(key, [c])
    }
    for (const g of extraGroups) if (g && !map.has(g)) map.set(g, [])
    const baseGroups = sortGroupNames([...map.keys()], groupOrder).map((group) => ({
      group,
      items: [...(map.get(group) ?? [])].sort((a, b) => a.sortOrder - b.sortOrder)
    }))
    return prioritizeGroupsByContext(baseGroups, (c) => c, sessionContext)
  }

  // 有搜索词：先按相关度排出前 N 条，再按分组归拢；组内顺序 = 相关度顺序
  const ranked = searchCommands({
    commands,
    query: kw,
    scope: { kind: 'all' },
    sort: 'smart',
    pinnedIds: savedPinned(),
    env,
    sessionContext
  }).filter((r) => r.hit)

  const map = new Map<string, Command[]>()
  for (const r of ranked) {
    const key = r.command.group || DEFAULT_COMMAND_GROUP
    const list = map.get(key)
    if (list) list.push(r.command)
    else map.set(key, [r.command])
  }
  // 搜索态下组也按「组内最高分」排序：命中密集的分组排在前面
  const groupScore = new Map<string, number>()
  const groupMatched = new Map<string, boolean>()
  for (const r of ranked) {
    const key = r.command.group || DEFAULT_COMMAND_GROUP
    groupScore.set(key, Math.max(groupScore.get(key) ?? 0, r.score))
    if (r.contextMatched) groupMatched.set(key, true)
  }
  return [...map.keys()]
    .sort((a, b) => (groupScore.get(b) ?? 0) - (groupScore.get(a) ?? 0))
    .map((group) => ({
      group,
      items: map.get(group) ?? [],
      contextMatched: groupMatched.get(group) === true
    }))
}
