import { create } from 'zustand'
import type { Connection, ConnectionInput } from '@shared/types'
import { call } from '@/lib/ipc'
import { fuzzyMatch } from '@/lib/fuzzy'
import { tNow } from '@/i18n/core'
import { useSettingsStore } from './settingsStore'
import { useToastStore } from './toastStore'

/** 未分组连接的内部数据分组名（与主进程/JSON 存储一致，不随界面语言改变） */
const DEFAULT_GROUP = '\u9ed8\u8ba4'

/**
 * 连接分组的两套来源：
 * 1. 连接对象自带 group 字段（数据本身）；
 * 2. settings.connectionGroups 里登记的空分组（新建了还没放连接）。
 * 显式登记过的分组按 connectionGroupOrder 排，其余按名称排。
 */

function savedGroups(): string[] {
  return useSettingsStore.getState().settings.connectionGroups ?? []
}

function savedOrder(): string[] {
  return useSettingsStore.getState().settings.connectionGroupOrder ?? []
}

function savedCollapsed(): Record<string, boolean> {
  return useSettingsStore.getState().settings.connectionGroupCollapsed ?? {}
}

let collapsedInFlight = false
let collapsedDirty = false

/**
 * 串行合并落盘连接分组折叠状态。
 *
 * 为什么不直接调用 settingsStore.update：
 * 1. 用户连续快点多个分组头时，并行 IPC 回包顺序可能让旧快照短暂把新点击盖回去；
 * 2. 折叠分组不需要触发全量 applyTheme / applyHighlightPrefs 重算。
 */
async function flushCollapsed(): Promise<void> {
  if (collapsedInFlight) {
    collapsedDirty = true
    return
  }
  collapsedInFlight = true
  try {
    do {
      collapsedDirty = false
      const snapshot = { ...savedCollapsed() }
      const raw = await window.api.settings.set({ connectionGroupCollapsed: snapshot })
      if (!collapsedDirty && raw.ok && raw.data) {
        useSettingsStore.setState({ settings: raw.data })
      }
    } while (collapsedDirty)
  } finally {
    collapsedInFlight = false
  }
}

function writeCollapsed(next: Record<string, boolean>): Promise<void> {
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, connectionGroupCollapsed: next }
  }))
  return flushCollapsed()
}

async function writeOrder(order: string[]): Promise<void> {
  const next = [...new Set(order.filter(Boolean))]
  // 先本地乐观写入，避免拖拽后要等一次 IPC 往返才落位
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, connectionGroupOrder: next }
  }))
  await useSettingsStore.getState().update({ connectionGroupOrder: next })
}

interface ConnectionState {
  connections: Connection[]
  loaded: boolean
  keyword: string

  load: () => Promise<void>
  save: (input: ConnectionInput) => Promise<Connection | null>
  remove: (id: string) => Promise<boolean>
  /** 批量删除，返回实际删除条数 */
  removeMany: (ids: string[]) => Promise<number>
  /**
   * 批量改标签：一次 IPC + 一次落盘 + 一次重渲染。
   * 原来多选打标签是逐条 save()，500 条 = 500 次 IPC 与 500 次全量重渲染。
   */
  updateTags: (ids: string[], tags: string[], mode?: 'add' | 'remove' | 'replace') => Promise<number>
  setKeyword: (kw: string) => void
  /** 「只看这组」：限定只渲染某个分组，null = 不限制 */
  onlyGroup: string | null
  setOnlyGroup: (group: string | null) => void
  /** 设置分组色标（传 undefined 清除） */
  setGroupColor: (group: string, color: string | undefined) => Promise<void>
  /**
   * 折叠/展开一个分组。
   * currentlyCollapsed 必须传「界面当前的视觉状态」——超长分组是默认折叠但
   * collapsed[group] 仍是 undefined，若只按 !collapsed[group] 取反，
   * 第一次点击会把它设成「折叠」，看起来像点了没反应。
   */
  toggleGroup: (group: string, currentlyCollapsed?: boolean) => void

  /** 新建一个空分组（还不含连接），返回是否成功 */
  createGroup: (name: string) => Promise<boolean>
  /** 重命名分组：整组连接一次迁移 */
  /** @returns 是否真的改了名（false = 空名/重名/IPC 失败） */
  renameGroup: (oldName: string, newName: string) => Promise<boolean>
  /** 删除分组及其下全部连接，返回删除的连接数；null 表示失败 */
  deleteGroup: (group: string) => Promise<number | null>
  /** 批量把连接移到另一个分组（用于「移到分组」菜单） */
  moveToGroup: (ids: string[], group: string) => Promise<number>
  /** 设置分组显示顺序 */
  setGroupOrder: (order: string[]) => Promise<void>
}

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
          legacyAlgorithms: c.legacyAlgorithms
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

export interface ConnectionGroup {
  group: string
  items: Connection[]
}

/**
 * 单条连接的相关度打分。
 *
 * 匹配策略（精准度优先，避免 NAT 同 IP 误命中上千条）：
 * - 对结构化字段（host / port / host:port / username / serial.path）只做**连续子串匹配**
 *   （hit.direct === true）：否则在数千台共用同一 NAT IP（如 10.42.42.200）的设备里
 *   搜索 `1022` 会被子序列匹配到 `10.42.42.200`，一下子吐出全部设备。
 * - 当查询本身是纯数字/IP/端口/编号样式（如 `1022`、`3001`、`10.42.42.200:41506`）时，
 *   对名称/标签/分组同样只做连续子串匹配，避免 `1022` 跨字符误命中 `v1-0-2-2`。
 * - 其余字母/中文查询（如 `r223` → 「机器人-R223」、`盘空` → 「查看磁盘空间」）
 *   在名称/标签/分组上继续保留 fuzzy 子序列匹配。
 *
 * 权重理由：名字最能代表意图；主机/端口/串口次之；用户名、标签、分组递减。
 */
const FIELD_WEIGHT = { name: 1000, host: 500, port: 450, username: 400, tag: 200, group: 100 } as const

/** 纯数字/IP/端口/路径分隔符组成的查询视为结构化编号查询，禁止跳字子序列匹配 */
const STRUCTURED_QUERY_RE = /^[\d.:/\\-]+$/

function directMatch(text: string | undefined, kw: string): number {
  if (!text) return 0
  const hit = fuzzyMatch(text, kw)
  return hit && hit.direct ? hit.score : 0
}

export interface ConnectionMatch {
  connection: Connection
  score: number
}

export function scoreConnection(c: Connection, kw: string): number {
  const q = kw.trim()
  if (!q) return 0

  const structured = STRUCTURED_QUERY_RE.test(q)
  const matchFree = (text: string): number => {
    const hit = fuzzyMatch(text, q)
    if (!hit) return 0
    if (structured && !hit.direct) return 0
    return hit.score
  }

  let best = 0

  const nameScore = matchFree(c.name)
  if (nameScore > 0) best = Math.max(best, nameScore + FIELD_WEIGHT.name)

  const hostScore = directMatch(c.host, q)
  if (hostScore > 0) best = Math.max(best, hostScore + FIELD_WEIGHT.host)

  if (c.port > 0) {
    const portScore = directMatch(String(c.port), q)
    if (portScore > 0) best = Math.max(best, portScore + FIELD_WEIGHT.port)

    if (c.host) {
      const hostPortScore = directMatch(`${c.host}:${c.port}`, q)
      if (hostPortScore > 0) best = Math.max(best, hostPortScore + FIELD_WEIGHT.host)
    }
  }

  if (c.serial?.path) {
    const serialScore = directMatch(c.serial.path, q)
    if (serialScore > 0) best = Math.max(best, serialScore + FIELD_WEIGHT.host)
  }

  const userScore = directMatch(c.username, q)
  if (userScore > 0) best = Math.max(best, userScore + FIELD_WEIGHT.username)

  for (const t of c.tags) {
    const tagScore = matchFree(t)
    if (tagScore > 0) best = Math.max(best, tagScore + FIELD_WEIGHT.tag)
  }

  const groupScore = matchFree(c.group || DEFAULT_GROUP)
  if (groupScore > 0) best = Math.max(best, groupScore + FIELD_WEIGHT.group)

  return best
}

/**
 * 过滤 + 按分组聚合并排序（最近使用的排前面）。
 *
 * 空分组也要出现在列表里 —— 用户新建分组后立刻能看到并往里放连接，
 * 否则「新建分组」点了像没反应。空分组只来自 settings.connectionGroups。
 *
 * 搜索时组内按相关度排（而不是最近使用）：用户输关键字就是要找最匹配的那条，
 * 最近使用在这里是干扰项。
 */
export function groupConnections(
  connections: Connection[],
  keyword: string,
  extraGroups: string[] = [],
  order: string[] = [],
  /** 只看这一组（侧栏点分组名进入的「聚焦」态）；null/undefined = 全部 */
  onlyGroup?: string | null
): ConnectionGroup[] {
  const kw = keyword.trim()
  // 聚焦某组时先按组裁剪，再做关键字匹配 —— 两者的交集才是用户要的
  const scoped = onlyGroup
    ? connections.filter((c) => (c.group || DEFAULT_GROUP) === onlyGroup)
    : connections
  let filtered: Connection[]
  /** 搜索态下的相关度表，用于组内排序 */
  let scoreById: Map<string, number> | null = null

  if (kw) {
    const scored: ConnectionMatch[] = []
    for (const c of scoped) {
      const score = scoreConnection(c, kw)
      if (score > 0) scored.push({ connection: c, score })
    }
    // 相关度只在搜索态需要，非搜索态避免多建一个 Map
    scoreById = new Map(scored.map((s) => [s.connection.id, s.score]))
    filtered = scored.map((s) => s.connection)
  } else {
    filtered = scoped
  }

  const map = new Map<string, Connection[]>()
  for (const c of filtered) {
    const key = c.group || DEFAULT_GROUP
    const list = map.get(key)
    if (list) list.push(c)
    else map.set(key, [c])
  }

  /*
   * 搜索时只显示有命中的分组：空分组在搜索语境下是噪音，
   * 用户找的是某条连接，不是某个还没放东西的目录。
   */
  if (!kw) {
    for (const g of extraGroups) {
      if (!g || !g.trim() || map.has(g)) continue
      // 聚焦态下只保留被聚焦的那个空分组
      if (onlyGroup && g !== onlyGroup) continue
      map.set(g, [])
    }
  }

  const rank = new Map(order.map((g, i) => [g, i]))
  const byName = (a: string, b: string): number => {
    const ra = rank.get(a)
    const rb = rank.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.localeCompare(b, 'zh-CN')
  }

  return [...map.entries()]
    .sort(([a], [b]) => byName(a, b))
    .map(([group, items]) => ({
      group,
      items: [...items].sort((a, b) => {
        if (scoreById) {
          const d = (scoreById.get(b.id) ?? 0) - (scoreById.get(a.id) ?? 0)
          if (d !== 0) return d
        }
        return (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)
      })
    }))
}
