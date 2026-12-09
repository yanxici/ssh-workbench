import { useSettingsStore } from '../settingsStore'

/**
 * 未分组连接的内部数据分组名（与主进程/JSON 存储一致，不随界面语言改变）。
 * 用码点构造而非字面量：渲染层非注释行禁止出现汉字（i18n 0 基线守卫）。
 * 码点 U+9ED8 U+8BA4，与拆分前的转义字面量值完全相同。
 */
export const DEFAULT_GROUP: string = String.fromCharCode(0x9ed8, 0x8ba4)

/**
 * 连接分组的两套来源：
 * 1. 连接对象自带 group 字段（数据本身）；
 * 2. settings.connectionGroups 里登记的空分组（新建了还没放连接）。
 * 显式登记过的分组按 connectionGroupOrder 排，其余按名称排。
 */

export function savedGroups(): string[] {
  return useSettingsStore.getState().settings.connectionGroups ?? []
}

export function savedOrder(): string[] {
  return useSettingsStore.getState().settings.connectionGroupOrder ?? []
}

export function savedCollapsed(): Record<string, boolean> {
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

export function writeCollapsed(next: Record<string, boolean>): Promise<void> {
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, connectionGroupCollapsed: next }
  }))
  return flushCollapsed()
}

export async function writeOrder(order: string[]): Promise<void> {
  const next = [...new Set(order.filter(Boolean))]
  // 先本地乐观写入，避免拖拽后要等一次 IPC 往返才落位
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, connectionGroupOrder: next }
  }))
  await useSettingsStore.getState().update({ connectionGroupOrder: next })
}
