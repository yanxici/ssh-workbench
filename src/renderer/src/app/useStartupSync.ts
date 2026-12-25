import { useEffect, useRef } from 'react'
import { installErrorReporter } from '@/lib/errorReporter'
import { prefetchTerminalChunkIdle } from '@/lib/terminalChunk'
import { startHeuristicSweep, stopHeuristicSweep } from '@/lib/taskNotify'
import { isNestedPane } from '@/lib/paneRegistry'
import { afterFirstPaint } from '@/lib/afterFirstPaint'
import { useSettingsStore } from '@/stores/settingsStore'
import { useConnectionStore } from '@/stores/connectionStore'
import { useCommandStore } from '@/stores/commandStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSplitStore } from '@/stores/splitStore'
import { useTunnelStore } from '@/stores/tunnelStore'
import { useMetricsStore } from '@/stores/metricsStore'
import { useUpdateStore } from '@/stores/updateStore'
import { tNow } from '@/i18n'

/**
 * 启动期同步：错误上报、首轮数据加载、会话/分屏恢复、退出记账、启发式巡检。
 *
 * 从 App 外壳原样搬出，effect 的注册顺序与依赖保持不变 ——
 * 会话恢复与分屏恢复共用 startupRestoredIds，必须留在同一个 hook 里。
 */
let startupPrefetched = false

/**
 * 在 React 挂载前并行发起首屏关键三路 IPC，与首次 render 重叠执行；
 * 模块级幂等守卫保证即使 useStartupSync 随后挂载也不会重复发请求。
 */
export function prefetchStartupData(): void {
  if (startupPrefetched) return
  startupPrefetched = true
  void useSettingsStore.getState().load()
  void useConnectionStore.getState().load()
  void useCommandStore.getState().load()
}

export function useStartupSync(): void {
  // 全局错误上报只需装一次；放在最外层组件的挂载期
  useEffect(() => {
    installErrorReporter()
    return prefetchTerminalChunkIdle()
  }, [])

  const sessions = useSessionStore((s) => s.sessions)
  const settings = useSettingsStore((s) => s.settings)
  /*
   * 连接表要**订阅**，不能只在恢复 effect 里 getState()：
   * loadSettings 通常比 loadConnections 先返回，那时连接表还是空的，
   * 拿它去判「有没有可恢复的连接」会得到「没有」，恢复就此永久跳过。
   */
  const connections = useConnectionStore((s) => s.connections)

  /* ---------- 启动加载 ---------- */
  useEffect(() => {
    /*
     * 首帧关键三路已由 main.tsx 调用 prefetchStartupData() 并行发出；
     * 此处仅作幂等兜底（测试环境单独挂载 App 时仍会拉取）。
     */
    prefetchStartupData()
    /*
     * 非首屏关键的三路推迟到首帧绘制之后，不和上面三路在首帧前抢主线程。
     * 事件订阅（useMainEvents）仍在挂载期立即注册，推迟的只是「主动拉一次」，
     * 期间主进程推来的事件照常落进各自的 store，不会丢。
     */
    return afterFirstPaint(() => {
      void useTunnelStore.getState().load()
      // 渲染层重载后主进程可能仍在采样：对齐监控状态
      void useMetricsStore.getState().syncStates()
      /*
       * 更新状态对齐。
       *
       * 事件订阅是「订阅之后才收得到」，而主进程的初始化与首轮检查
       * 可能发生在渲染层订阅之前（窗口建好后主进程立刻 initUpdater）。
       * 少了这一步，最快的一次检测结果就白丢了 —— 表现为「明明有新版，
       * 标题栏却一直是空的，得等下次检查」。
       */
      void useUpdateStore.getState().sync()
    })
  }, [])

  /* ---------- 会话恢复：启动时自动打开上次退出时的连接 ---------- */
  const restoredRef = useRef(false)
  /**
   * 只由「启动恢复」创建出来的会话 id。
   *
   * 自动分屏必须且只能对这批 id 触发一次：
   *   - 用户手动新建的标签（哪怕连接已有分屏记录）不该被强行拆成 N 格；
   *   - 关掉分屏某一格后剩下的那格，如果还允许恢复，就会当场再裂出一个新窗格 ——
   *     看起来像「关掉的分屏自己复活了」。
   * 触发后立刻移除，同一个 id 不会二次分屏。
   */
  const startupRestoredIds = useRef(new Set<string>())
  /*
   * 就绪判据用 store 的 loaded，而不是 connections.length === 0。
   *
   * 连接库为空（新装/清空过）时，length === 0 会让 effect 每次更新都早退；
   * 等用户手动建了第一条连接，length 变成 1，effect 反而在那时「就绪」，
   * 拿着上一轮遗留的 lastOpenSessions 莫名其妙恢复一批旧标签。
   */
  const connectionsLoaded = useConnectionStore((s) => s.loaded)
  /*
   * 就绪判据必须包含「设置已加载」。
   *
   * 旧实现只看 settings 对象在不在，而 store 在 load() 之前就带着一份 FALLBACK ——
   * 于是 restoreSessions: false 的用户在启动瞬间 effect 早退、什么也没标记，
   * 等设置真正加载完（或用户在盘中的设置页里把开关打开）effect 再跑一次，
   * 就把一份陈旧的 lastOpenSessions 全打开了。
   */
  const settingsLoaded = useSettingsStore((s) => s.loaded)
  useEffect(() => {
    // 设置与连接表都就绪，且只恢复一次
    if (restoredRef.current || !settingsLoaded || !connectionsLoaded) return

    const lastSessions = settings.restoreSessions ? settings.lastOpenSessions : undefined
    if (!lastSessions || lastSessions.length === 0) {
      /*
       * 没有待恢复项（含「恢复开关关着」）也要标记完成，否则后面每次设置更新
       * 都会重进这个 effect，用户盘中打开开关时会把陈旧列表放出来。
       */
      restoredRef.current = true
      return
    }

    /*
     * restoredRef 只在**定时器真正跑起来**时才置 true。
     *
     * 原来在 setTimeout 之前就置 true：只要启动 300ms 内 settings/connections
     * 任一次更新触发 cleanup（clearTimeout），重进 effect 时就被 restoredRef
     * 挡死，会话恢复永久失效 —— 开发态 StrictMode 的双挂载必然踩到。
     */
    const openSession = useSessionStore.getState().open

    // 延迟恢复，避免在初始化期间阻塞
    const timer = setTimeout(() => {
      restoredRef.current = true
      lastSessions.forEach(({ connectionId, connectionName }) => {
        const conn = connections.find((c) => c.id === connectionId)
        if (!conn) {
          // 连接已被删除，跳过
          console.warn(
            tNow('common.app.restoreMissing', { name: connectionName, id: connectionId })
          )
          return
        }
        /*
         * kind / serial 必须一起带过去：
         * 少了它们，恢复出来的串口会话会被当成 SSH 去连 host:22，
         * 永远连不上（而用户看到的现象是「串口标签打不开」）。
         */
        const sid = openSession({
          id: conn.id,
          name: conn.name,
          host: conn.host,
          username: conn.username,
          kind: conn.kind,
          serial: conn.serial
        })
        startupRestoredIds.current.add(sid)
      })
    }, 300)
    return () => clearTimeout(timer)
  }, [settings, settingsLoaded, connections, connectionsLoaded])

  /* ---------- 分屏树：会话连上后按连接恢复，会话消失后摘格 ---------- */
  useEffect(() => {
    /*
     * 两件事合在一个 effect 里，因为它们看的是同一份数据（会话列表）：
     *
     *   reconcile   会话被关掉（断线后手动关、批量执行后清理）时，
     *               树里留下的空叶子要摘掉；否则那一格永远是一块黑。
     *               它自己判「有没有变化」，没变化直接 return，不会触发重渲染。
     *
     *   restoreFor  会话进入 connected 才有必要补开 shell；
     *               restoreSessions 关掉时不恢复 —— 用户的意思就是「别记账」。
     */
    useSplitStore.getState().reconcile()
    if (!settings?.restoreSessions) return
    const layout = settings.splitLayout
    if (!layout || Object.keys(layout).length === 0) return
    for (const s of sessions) {
      if (!startupRestoredIds.current.has(s.id)) continue
      if (s.status !== 'connected') continue
      /*
       * 只对「独立标签」恢复：分屏格自己也是 connected，拿它去恢复会按同一个
       * connectionId 再开一整棵新树，开出 s3、s4……无限膨胀。
       */
      if (isNestedPane(s.id)) {
        startupRestoredIds.current.delete(s.id)
        continue
      }
      /*
       * 触发一次就出队，无论恢复成功与否。
       * 留在集合里的后果是：用户关掉分屏的一格（或把树合回单格）之后，
       * 下一次 sessions 变化时这里又会命中同一个 id、又看到旧的 splitLayout，
       * 于是当场把刚关掉的分屏再裂一遍。
       */
      startupRestoredIds.current.delete(s.id)
      if (!layout[s.connectionId]) continue
      useSplitStore.getState().restoreFor(s.id)
    }
  }, [sessions, settings?.restoreSessions, settings?.splitLayout])

  /* ---------- 退出时保存打开的会话列表 ---------- */
  /*
   * 离开窗口时记下当前打开的会话。
   *
   * 两个坑：
   * 1) 原来只在 toSave.length > 0 时写 —— 用户把标签全关掉再退出，
   *    上一次的恢复列表原样留在设置里，下次启动又自动打开一堆他明确关掉的会话。
   * 2) update() 是异步 IPC，beforeunload 之后再派发的写很可能随窗口一起没了。
   *    所以记账改成 pagehide/visibilitychange 双保险，并且只在内容真的变了才写，
   *    避免每次切后台都刷一次磁盘。
   */
  useEffect(() => {
    if (!settings.restoreSessions) return

    const remember = (): void => {
      const toSave = sessions
        /*
         * 只记顶层标签。
         *
         * 分屏格也是 connected、也带同一个 connectionId，记进去就会在下次启动时
         * 变成 N 个独立标签：1 个标签分 3 格 → 记 3 条 → 启动开 3 个标签 →
         * 每个都按同一份布局再裂成 3 格 = 9 个 shell，再重启 27 个，
         * 直接撑爆远端 MaxSessions。
         */
        .filter(
          (s) =>
            !isNestedPane(s.id) && (s.status === 'connected' || s.status === 'connecting')
        )
        // 最多保存 10 个会话避免文件膨胀
        .slice(0, 10)
        .map((s) => ({ connectionId: s.connectionId, connectionName: s.connectionName }))

      const prev = useSettingsStore.getState().settings.lastOpenSessions ?? []
      const same =
        prev.length === toSave.length &&
        prev.every(
          (p, i) =>
            p.connectionId === toSave[i].connectionId && p.connectionName === toSave[i].connectionName
        )
      if (same) return
      void useSettingsStore.getState().update({ lastOpenSessions: toSave })
    }

    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') remember()
    }
    window.addEventListener('beforeunload', remember)
    window.addEventListener('pagehide', remember)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('beforeunload', remember)
      window.removeEventListener('pagehide', remember)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [sessions, settings.restoreSessions])

  /*
   * 启发式通知的巡检定时器。
   *
   * 挂在 mounted 上而不是跟设置走：定时器内部每轮自己读一次偏好，
   * 关掉启发式时那个 tick 直接 return —— 比"开关变化时启停定时器"少一条
   * 容易漏写的同步路径（比如用户从设置面板里关掉，这里没收到通知）。
   */
  useEffect(() => {
    startHeuristicSweep()
    return () => stopHeuristicSweep()
  }, [])
}
