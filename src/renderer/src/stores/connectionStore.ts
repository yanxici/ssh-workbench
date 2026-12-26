import { create } from 'zustand'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { useSettingsStore } from './settingsStore'
import { useToastStore } from './toastStore'
import {
  DEFAULT_GROUP,
  savedCollapsed,
  savedGroups,
  savedOrder,
  writeCollapsed,
  writeOrder
} from './connection/groupPrefs'
import type { ConnectionState } from './connection/types'

/*
 * 薄门面：分组偏好落盘见 connection/groupPrefs，搜索/分组聚合见 connection/search。
 * 对外导出面与拆分前保持一致。
 */
export {
  groupConnections,
  scoreConnection,
  type ConnectionGroup,
  type ConnectionMatch
} from './connection/search'

export const useConnectionStore = create<ConnectionState>()((set, get) => ({
  connections: [],
  loaded: false,
  keyword: '',
  onlyGroup: null,

  load: async () => {
    /*
     * 失败时不能落成 `list ?? []`。call() 在 IPC 失败时返回 null，直接展开成空数组
     * 等于「一次瞬时失败把界面上的连接全清空」——用户看到列表变空，还以为配置丢了。
     * 加载失败只标记 loaded（免首屏一直转圈），保留上一次成功拿到的那份。
     */
    const list = await call(window.api.conn.list(), { silent: true })
    if (list === null) {
      set({ loaded: true })
      return
    }
    set({ connections: list, loaded: true })
  },

  save: async (input) => {
    const saved = await call(window.api.conn.save(input), {
      errorTitle: tNow('conn.ui.store.saveFailed')
    })
    if (saved) {
      set((s) => {
        const idx = s.connections.findIndex((c) => c.id === saved.id)
        const next = [...s.connections]
        if (idx >= 0) next[idx] = saved
        else next.push(saved)
        return { connections: next }
      })
      // 保存到新分组名时，把它登记进分组表，否则空分组一刷新就消失
      const g = (saved.group || DEFAULT_GROUP).trim()
      if (g && !savedGroups().includes(g) && !savedOrder().includes(g)) {
        await useSettingsStore.getState().update({ connectionGroups: [...savedGroups(), g] })
      }
    }
    return saved
  },

  remove: async (id) => {
    const res = await call(window.api.conn.remove(id), { silent: true })
    if (res === null) return false
    set((s) => ({ connections: s.connections.filter((c) => c.id !== id) }))
    return true
  },

  removeMany: async (ids) => {
    if (ids.length === 0) return 0
    const n = await call(window.api.conn.removeMany(ids), {
      errorTitle: tNow('conn.ui.store.removeManyFailed')
    })
    if (n === null) return 0
    const gone = new Set(ids)
    set((s) => ({ connections: s.connections.filter((c) => !gone.has(c.id)) }))
    return n
  },

  updateTags: async (ids, tags, mode = 'add') => {
    if (ids.length === 0) return 0
    const n = await call(window.api.conn.updateTags(ids, tags, mode), {
      errorTitle: tNow('conn.ui.store.updateTagsFailed')
    })
    if (n === null) return 0
    /*
     * 本地只改标签字段，不整表重取。
     * 主进程返回的条数用于判断是否有变化；实际标签值按同一规则本地合并，
     * 保证界面与落盘一致（add 去重 / remove 剔除 / replace 覆盖）。
     */
    const want = new Set(ids)
    const clean = tags.map((t) => t.trim()).filter(Boolean)
    set((s) => ({
      connections: s.connections.map((c) => {
        if (!want.has(c.id)) return c
        const current = c.tags ?? []
        const next =
          mode === 'replace'
            ? clean
            : mode === 'remove'
              ? current.filter((t) => !clean.includes(t))
              : Array.from(new Set([...current, ...clean]))
        return { ...c, tags: next }
      })
    }))
    return n
  },

  setKeyword: (keyword) => set({ keyword }),
  setOnlyGroup: (onlyGroup) => {
    set({ onlyGroup })
    // 进入「只看这组」时若该组此前被折叠（含超长组默认折叠），自动展开，避免点进去却只见一条收起的分组头
    if (onlyGroup && savedCollapsed()[onlyGroup] !== false) {
      void writeCollapsed({ ...savedCollapsed(), [onlyGroup]: false })
    }
  },

  setGroupColor: async (group, color) => {
    const cur = { ...(useSettingsStore.getState().settings.connectionGroupColors ?? {}) }
    if (color) cur[group] = color
    else delete cur[group]
    await useSettingsStore.getState().update({ connectionGroupColors: cur })
  },

  toggleGroup: (group, currentlyCollapsed) => {
    const cur = savedCollapsed()
    // 有显式状态就按它取反（这是默认折叠分组第一次点击的正确行为）
    const nextCollapsed = currentlyCollapsed !== undefined ? !currentlyCollapsed : !cur[group]
    void writeCollapsed({ ...cur, [group]: nextCollapsed })
  },

  createGroup: async (name) => {
    const g = name.trim()
    if (!g) return false
    const exists =
      get().connections.some((c) => (c.group || DEFAULT_GROUP) === g) || savedGroups().includes(g)
    if (exists) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('conn.ui.store.groupExists', {
          group: g === DEFAULT_GROUP ? tNow('conn.ui.defaultGroup') : g
        })
      })
      return false
    }
    await useSettingsStore.getState().update({ connectionGroups: [...savedGroups(), g] })
    return true
  },

  renameGroup: async (oldName, newName) => {
    const g = newName.trim()
    if (!g || g === oldName) return false
    // 目标名已被占用：拒绝并提示，避免两组合并成一组这种意外
    const clash =
      get().connections.some((c) => (c.group || DEFAULT_GROUP) === g) ||
      savedGroups().includes(g)
    if (clash) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('conn.ui.store.groupExists', {
          group: g === DEFAULT_GROUP ? tNow('conn.ui.defaultGroup') : g
        })
      })
      return false
    }

    // 主进程一次读改写完成，避免逐条保存
    const moved = await call(window.api.conn.renameGroup(oldName, g), {
      errorTitle: tNow('conn.ui.store.renameGroupFailed')
    })
    if (moved === null) return false

    const groups = savedGroups().filter((x) => x !== oldName)
    if (!groups.includes(g)) groups.push(g)
    await useSettingsStore.getState().update({ connectionGroups: groups })

    // 排序位置随名称一起迁移（改名后不跑到末尾）
    const order = savedOrder()
    if (order.includes(oldName)) {
      await writeOrder([...new Set(order.map((x) => (x === oldName ? g : x)))])
    }

    /*
     * 分组配色也要跟着改名走。
     * 旧实现只搬了顺序和折叠状态，颜色留在旧键上：改完名分组颜色一路变回默认，
     * 而旧键永远赖在设置里（再建一个同名分组会突然继承上一个人的颜色）。
     */
    const colors = { ...(useSettingsStore.getState().settings.connectionGroupColors ?? {}) }
    if (oldName in colors) {
      colors[g] = colors[oldName]
      delete colors[oldName]
      await useSettingsStore.getState().update({ connectionGroupColors: colors })
    }

    // 折叠状态跟随名称迁移并落盘
    const collapsed = { ...savedCollapsed() }
    if (oldName in collapsed) {
      collapsed[g] = collapsed[oldName]
      delete collapsed[oldName]
      await writeCollapsed(collapsed)
    }

    /*
     * 「只看这组」也要跟着改。
     * 过滤条件还停在旧组名上时，侧栏会一条都匹配不到 ——
     * 用户重命名完发现整个连接列表空了，还以为名字写坏了。
     */
    set((s) => ({ onlyGroup: s.onlyGroup === oldName ? g : s.onlyGroup }))
    await get().load()
    return true
  },

  deleteGroup: async (group) => {
    const removed = await call(window.api.conn.deleteGroup(group), {
      errorTitle: tNow('conn.ui.store.deleteGroupFailed')
    })
    if (removed === null) return null
    if (savedGroups().includes(group)) {
      await useSettingsStore
        .getState()
        .update({ connectionGroups: savedGroups().filter((x) => x !== group) })
    }
    if (savedOrder().includes(group)) {
      await writeOrder(savedOrder().filter((x) => x !== group))
    }
    // 分组没了，它的配色键也必须删掉，否则以后新建同名分组会白捡旧颜色
    const colors = { ...(useSettingsStore.getState().settings.connectionGroupColors ?? {}) }
    if (group in colors) {
      delete colors[group]
      await useSettingsStore.getState().update({ connectionGroupColors: colors })
    }
    // 分组没了，折叠状态键一并清理，避免以后新建同名分组继承旧折叠偏好
    const collapsed = { ...savedCollapsed() }
    if (group in collapsed) {
      delete collapsed[group]
      await writeCollapsed(collapsed)
    }
    // 删除正在「只看这组」的分组后必须退出过滤，否则侧栏空白且没有退出口
    if (get().onlyGroup === group) set({ onlyGroup: null })
    await get().load()
    return removed
  },

  moveToGroup: async (ids, group) => {
    const g = group.trim()
    if (!g || ids.length === 0) return 0
    const targets = get().connections.filter((c) => ids.includes(c.id))
    let moved = 0
    for (const c of targets) {
      if ((c.group || DEFAULT_GROUP) === g) continue
      const saved = await call(
        window.api.conn.save({
          id: c.id,
          name: c.name,
          host: c.host,
          port: c.port,
          username: c.username,
          authType: c.authType,
          privateKeyPath: c.privateKeyPath,
          group: g,
          tags: c.tags,
          color: c.color,
          remark: c.remark,
          proxyJump: c.proxyJump,
          proxy: c.proxy,
          /*
           * 这三个也必须原样带过去：主进程 saveConnection 是「用入参整体重算
           * 一条记录」，缺省 kind 会按 'ssh' 处理并把 serial / legacyAlgorithms
           * 覆写成 undefined —— 一次拖动分组就能把串口配置永久抹掉。
           */
          kind: c.kind,
          serial: c.serial,
          legacyAlgorithms: c.legacyAlgorithms,
          forwardAgent: c.forwardAgent,
          compression: c.compression
        }),
        { errorTitle: tNow('conn.ui.store.moveGroupFailed') }
      )
      if (saved) moved++
    }
    if (moved > 0) {
      if (!savedGroups().includes(g)) {
        await useSettingsStore.getState().update({ connectionGroups: [...savedGroups(), g] })
      }
      await get().load()
    }
    return moved
  },

  setGroupOrder: async (order) => {
    await writeOrder(order)
  }
}))
