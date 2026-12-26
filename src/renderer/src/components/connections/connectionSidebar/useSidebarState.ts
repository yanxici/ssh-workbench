import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import type { Connection, ConnectionInput } from '@shared/types'
import { groupConnections, useConnectionStore } from '@/stores/connectionStore'
import { DEFAULT_GROUP } from '@/stores/connection/groupPrefs'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { useI18n } from '@/i18n'
import { call } from '@/lib/ipc'
import { useTokenFlag } from '@/lib/useTokenFlag'
import { useContextMenu } from '@/components/ui'
import { EMPTY_COLLAPSED } from './constants'

export type OnEditConnection = (initial: Connection | null, preset?: Partial<ConnectionInput>) => void

/**
 * 侧栏的全部状态、派生数据与动作。视图分区（头部 / 分组 / 行 / 弹层）只读这里，
 * 不另持状态 —— 多选、拖拽、弹层之间的联动都依赖同一份 selectedIds / 菜单坐标。
 */
export function useSidebarState(onEdit: OnEditConnection) {
  const { t } = useI18n()
  const displayGroup = (g: string): string => (g === DEFAULT_GROUP ? t('conn.ui.defaultGroup') : g)
  /* 设计 token 灰度（阶段 1）：行高/动效收到新口径 */
  const tokensOn = useTokenFlag('connections')
  const connections = useConnectionStore((s) => s.connections)
  const keyword = useConnectionStore((s) => s.keyword)
  const setKeyword = useConnectionStore((s) => s.setKeyword)
  const collapsed = useSettingsStore((s) => s.settings.connectionGroupCollapsed) ?? EMPTY_COLLAPSED
  const toggleGroup = useConnectionStore((s) => s.toggleGroup)
  const remove = useConnectionStore((s) => s.remove)
  const removeMany = useConnectionStore((s) => s.removeMany)
  const save = useConnectionStore((s) => s.save)
  const createGroup = useConnectionStore((s) => s.createGroup)
  const renameGroup = useConnectionStore((s) => s.renameGroup)
  const deleteGroup = useConnectionStore((s) => s.deleteGroup)
  const setGroupOrder = useConnectionStore((s) => s.setGroupOrder)
  const savedGroups = useSettingsStore((s) => s.settings.connectionGroups)
  const savedOrder = useSettingsStore((s) => s.settings.connectionGroupOrder)
  const groupColors = useSettingsStore((s) => s.settings.connectionGroupColors)
  const onlyGroup = useConnectionStore((s) => s.onlyGroup)
  const setOnlyGroup = useConnectionStore((s) => s.setOnlyGroup)
  const setGroupColor = useConnectionStore((s) => s.setGroupColor)

  const sessions = useSessionStore((s) => s.sessions)
  const open = useSessionStore((s) => s.open)

  /*
   * 多选：Ctrl/Cmd 点加选，Shift 点按当前可见顺序连选。
   * 原来只有单个 selectedId，且它只用来画背景色 —— 选了也不能做任何事。
   * 2790 条连接要归组，只能一条条右键「移到分组」，这是最大的操作瓶颈。
   */
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  /** Shift 连选的锚点 */
  const anchorId = useRef<string | null>(null)
  const [pendingBatchDelete, setPendingBatchDelete] = useState(false)
  /** 批量编辑标签 */
  const [batchTagsOpen, setBatchTagsOpen] = useState(false)
  /**
   * 批量移动：待移动的 id 集合 + 弹出坐标。
   *
   * 坐标必须自己存一份，不能复读 menu.x/menu.y：ContextMenu 点条目时先
   * onClose()（= menu 置 null）再跑 onClick，靠 menu 做渲染条件的二级菜单
   * 永远不成立，点了「已选 N 条 · 移到分组」什么都不发生。
   */
  const [batchMove, setBatchMove] = useState<{ ids: string[]; x: number; y: number } | null>(
    null
  )
  /** 正在设置色标的分组名 */
  const [colorFor, setColorForState] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Connection | null>(null)
  const { menu, openMenu, closeMenu } = useContextMenu<Connection>()
  const transferMenu = useContextMenu<'transfer'>()
  const [transfer, setTransfer] = useState<'export' | 'import' | null>(null)

  // 分组管理的三个弹窗 / 一个右键菜单
  const groupMenu = useContextMenu<string>()
  const [newGroupOpen, setNewGroupOpen] = useState(false)
  /*
   * 「新建分组并移入…」的待移入清单。
   * 这个动作要连开两个弹层：先收起右键菜单 → 弹新建分组 → 建好再移进去。
   * 旧实现收菜单时就把 movingConn / batchMove 清空了，建组回调里只剩一个
   * createGroup(name)，连接留在原分组 —— 用户看到「已新建分组」，东西没搬过去。
   */
  const [pendingMoveIds, setPendingMoveIds] = useState<string[] | null>(null)
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null)
  const [pendingDeleteGroup, setPendingDeleteGroup] = useState<string | null>(null)
  /** 拖拽中的分组名（用于分组之间拖拽排序） */
  const [draggingGroup, setDraggingGroup] = useState<string | null>(null)
  /** 「移到分组」的目标连接 */
  const [movingConn, setMovingConn] = useState<Connection | null>(null)
  const moveToGroup = useConnectionStore((s) => s.moveToGroup)

  /*
   * 搜索防抖：keyword 一变就重算 2790 条连接的 5 字段匹配，
   * 每敲一个字母都全量重算会让输入明显掉帧。useDeferredValue 让
   * React 先保证输入框回显，把重算放到低优先级渲染里。
   */
  const deferredKeyword = useDeferredValue(keyword)
  /*
   * 搜索态下的临时折叠状态：搜索命中时默认自动展开所有有命中的分组
   * （即使该分组此前被用户手动合上），绝不改写 store 里保存的 collapsed 偏好；
   * 若用户在搜索态下再次手动点合某个组，只记在这份临时表里，换关键字或清空搜索即重置，
   * 清空搜索后自动恢复用户原本的折叠状态。
   */
  const [searchFolded, setSearchFolded] = useState<Record<string, boolean>>({})
  const trimmedSearch = deferredKeyword.trim()
  useEffect(() => {
    setSearchFolded({})
  }, [trimmedSearch])

  const groups = useMemo(
    () =>
      groupConnections(connections, deferredKeyword, savedGroups ?? [], savedOrder ?? [], onlyGroup),
    [connections, deferredKeyword, savedGroups, savedOrder, onlyGroup]
  )

  /** 搜索命中的总条数（用于提示「查到了多少条，但只显示前 N 条」） */
  const matchedTotal = useMemo(
    () => groups.reduce((n, g) => n + g.items.length, 0),
    [groups]
  )

  /*
   * 所有分组名（含空分组），用于「移到分组 / 新建同组」的候选列表。
   *
   * 必须来自**未过滤**的连接列表：groups 是经过搜索/只看某组之后的产物，
   * 一旦开着筛选，「移到分组」里就只剩命中的那几个组 —— 想把一条连接移到
   * 别的组，那个组根本不在候选里。顺序仍按 savedOrder 排，避免覆写顺序。
   */
  const allGroupNames = useMemo(() => {
    /*
     * 排序复用 groupConnections，别再自己写一套：这里曾硬编码把 '默认' 钉在
     * 第一位，用户把 '默认' 拖到中间后，动一下别的分组它就被弹回首位。
     * 空分组由 groupConnections 从 savedGroups 补进来，候选不会少。
     */
    const groups = groupConnections(connections, '', savedGroups ?? [], savedOrder ?? [], null).map(
      (g) => g.group
    )
    return groups.length > 0 ? groups : [DEFAULT_GROUP]
  }, [connections, savedGroups, savedOrder])

  /**
   * 连接 id → 会话索引。
   * 原实现把 `sessions.find(...)` 写在每个列表项里，复杂度 O(连接数 × 会话数)：
   * 连接上千条时，每渲染一轮要跑几万次比较。
   */
  const sessionByConn = useMemo(() => {
    const map = new Map<string, (typeof sessions)[number]>()
    for (const s of sessions) if (!map.has(s.connectionId)) map.set(s.connectionId, s)
    return map
  }, [sessions])

  /**
   * 每个分组当前渲染多少条。
   * 连接库可能有几千条（实测 2917 条同组），一次性铺出来会让侧栏卡死，
   * 因此分页渲染：默认一屏 60 条，滚到底部自动追加。
   * 同时默认折叠「超长分组」，用户主动点击才展开。
   */
  const [shown, setShown] = useState<Record<string, number>>({})

  const openConnection = (c: Connection): void => {
    open({
      id: c.id,
      name: c.name,
      host: c.host,
      username: c.username,
      kind: c.kind,
      serial: c.serial
    })
  }

  const duplicateConnection = async (c: Connection): Promise<void> => {
    const saved = await save({
      name: t('conn.ui.sidebar.copyNameSuffix', { name: c.name }),
      host: c.host,
      port: c.port,
      username: c.username,
      authType: c.authType,
      privateKeyPath: c.privateKeyPath,
      group: c.group,
      tags: c.tags,
      color: c.color,
      remark: c.remark,
      /*
       * 复制必须连同连接形态一起复制：漏 kind 会让副本变成空 SSH 连接，
       * 串口参数与老设备算法开关也会被主进程当成「显式清空」。
       */
      kind: c.kind,
      serial: c.serial,
      proxyJump: c.proxyJump,
      proxy: c.proxy,
      legacyAlgorithms: c.legacyAlgorithms,
      forwardAgent: c.forwardAgent,
      compression: c.compression
    })
    if (saved) {
      useToastStore.getState().push({
        kind: 'success',
        title: t('conn.ui.sidebar.duplicatedTitle'),
        detail: t('conn.ui.sidebar.duplicatedDetail')
      })
    }
  }

  const importFromClipboard = async (): Promise<void> => {
    const parsed = await call(window.api.conn.parseSshCommand(), { silent: true })
    if (!parsed || !parsed.ok) {
      useToastStore.getState().push({
        kind: 'warning',
        title: t('conn.ui.sidebar.clipNoSsh'),
        detail: t('conn.ui.sidebar.clipExample')
      })
      return
    }
    onEdit(null, {
      name: parsed.username ? `${parsed.username}@${parsed.host}` : parsed.host,
      host: parsed.host,
      port: parsed.port ?? 22,
      username: parsed.username ?? 'root',
      authType: parsed.privateKeyPath ? 'privateKey' : 'password',
      privateKeyPath: parsed.privateKeyPath
    })
  }

  /** 拖拽分组排序：放到 target 之前或之后 */
  const dropGroup = (src: string, target: string, after: boolean): void => {
    if (src === target) return
    const names = allGroupNames.filter((n) => n !== src)
    const ti = names.indexOf(target)
    if (ti < 0) return
    names.splice(after ? ti + 1 : ti, 0, src)
    void setGroupOrder(names)
  }

  return {
    onEdit,
    displayGroup,
    tokensOn,
    connections,
    keyword,
    setKeyword,
    collapsed,
    toggleGroup,
    remove,
    removeMany,
    createGroup,
    renameGroup,
    deleteGroup,
    groupColors,
    onlyGroup,
    setOnlyGroup,
    setGroupColor,
    selectedIds,
    setSelectedIds,
    anchorId,
    pendingBatchDelete,
    setPendingBatchDelete,
    batchTagsOpen,
    setBatchTagsOpen,
    batchMove,
    setBatchMove,
    colorFor,
    setColorForState,
    pendingDelete,
    setPendingDelete,
    menu,
    openMenu,
    closeMenu,
    transferMenu,
    transfer,
    setTransfer,
    groupMenu,
    newGroupOpen,
    setNewGroupOpen,
    pendingMoveIds,
    setPendingMoveIds,
    renamingGroup,
    setRenamingGroup,
    pendingDeleteGroup,
    setPendingDeleteGroup,
    draggingGroup,
    setDraggingGroup,
    movingConn,
    setMovingConn,
    moveToGroup,
    deferredKeyword,
    searchFolded,
    setSearchFolded,
    trimmedSearch,
    groups,
    matchedTotal,
    allGroupNames,
    sessionByConn,
    shown,
    setShown,
    openConnection,
    duplicateConnection,
    importFromClipboard,
    dropGroup
  }
}

export type SidebarState = ReturnType<typeof useSidebarState>
