import { useEffect, useRef } from 'react'
import { clearSession as clearHighlight, writeSessionData } from '@/lib/highlightRuntime'
import { applyZmodemState, forgetZmodemState, pushZmodemConfirm } from '@/lib/zmodemState'
import { flashSession, noteSessionOutput } from '@/lib/taskNotify'
import { paneOwnerOf } from '@/lib/paneRegistry'
import { shouldMarkUnread } from '@/lib/tabUnread'
import { pushSessionData, setSessionDataSink } from '@/lib/sessionDataBus'
import { onSessionClosed } from '@/lib/sessionLifecycle'
import { getSessionById, terminalRegistry, useSessionStore } from '@/stores/sessionStore'
import { resetSessionCwd } from '@/stores/cwdStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useToastStore } from '@/stores/toastStore'
import { useTunnelStore } from '@/stores/tunnelStore'
import { useDiagStore } from '@/stores/diagStore'
import { useBatchStore } from '@/stores/batchStore'
import { useMetricsStore } from '@/stores/metricsStore'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { useDiscoveryStore } from '@/stores/discoveryStore'
import { useTransferStore } from '@/stores/transferStore'
import { useUpdateStore } from '@/stores/updateStore'
import { useTftpStore } from '@/stores/tftpStore'
import { useTrzszStore } from '@/stores/trzszStore'
import { stampSerialChunk, useSerialMonitorStore } from '@/stores/serialMonitorStore'
import { tNow } from '@/i18n'

/**
 * 主进程事件订阅：终端写入、会话状态与各功能 store 的进度回灌。
 *
 * 只注册一次（空依赖）；回调里一律读 getState()，不从闭包取渲染期的值，
 * 否则切标签就要重建订阅，重建期间到达的字节会丢给已 dispose 的回调。
 */
export function useMainEvents(): void {
  const reconnectDividerPendingRef = useRef(new Set<string>())
  useEffect(
    () =>
      onSessionClosed((sessionId) => {
        reconnectDividerPendingRef.current.delete(sessionId)
      }),
    []
  )

  /* ---------- 主进程事件 -> 终端写入 / 会话状态 ---------- */
  useEffect(() => {
    /*
     * 终端派发器只注册一次。它由 sessionDataBus 在终端就绪后调用，
     * 既服务实时输出，也服务「挂载前积压、就绪后排空」的帧。
     */
    setSessionDataSink((sessionId, frame) => {
      writeSessionData(sessionId, terminalRegistry.get(sessionId)?.term, frame.data)
    })
    const offData = window.api.on.sessionData(({ sessionId, data }) => {
      /*
       * 先记账再写终端：启发式"终端静默即疑似结束"靠这个时间戳判定。
       * 放在最前面是因为 ZMODEM 分支会 return —— 传输期间的字节同样说明
       * "设备还活着、还在干活"，不该被当成静默。
       */
      noteSessionOutput(sessionId)
      /*
       * 后台标签的未读圆点：只有「此刻看不见的标签」才亮。判据全在
       * shouldMarkUnread 里，这里只负责把当前快照递进去 —— 读 getState()
       * 而不是从闭包取 activeId，否则这个 effect 每次切标签都要重建，
       * 重建期间到达的字节会丢给一个已经 dispose 的回调。
       */
      const unreadState = useSessionStore.getState()
      /*
       * 只查一次会话对象，未读判定与下面的串口判定共用。
       * 原来这里两处各 sessions.find 一次（每帧两次 O(n)，多标签时肉眼可见），
       * 换成 getSessionById 的引用缓存索引。
       */
      const session = getSessionById(sessionId)
      const unreadOwner = paneOwnerOf(sessionId)
      const unreadVisible =
        unreadState.activeId !== null && paneOwnerOf(unreadState.activeId) === unreadOwner
      const unreadStatus = session?.status ?? 'disconnected'
      if (
        shouldMarkUnread({
          isVisibleInActiveTab: unreadVisible,
          status: unreadStatus,
          data,
          leftAt: unreadState.tabLeftAt[unreadOwner],
          now: Date.now()
        })
      ) {
        unreadState.markUnread(unreadOwner)
      }
      /*
       * 交给会话总线：终端已就绪就直通上面的派发器；未就绪（首屏、
       * TerminalView 懒加载中、StrictMode 重挂）先入每个会话自己的
       * 有界 FIFO，等 registry.set 完成后再按序排空。
       * 这样「字节先到、终端后到」不再静默丢失。
       */
      let outgoing = data
      if (session?.kind === 'serial') {
        useSerialMonitorStore.getState().recordData(sessionId, data)
        if (useSerialMonitorStore.getState().timestampById[sessionId]) {
          outgoing = stampSerialChunk(sessionId, data)
        }
      }
      pushSessionData(sessionId, { data: outgoing })
    })
    const offStatus = window.api.on.sessionStatus(({ sessionId, status, error, phase, cwd }) => {
      if (status === 'disconnected' || status === 'error') {
        reconnectDividerPendingRef.current.add(sessionId)
      } else if (status === 'connected' && reconnectDividerPendingRef.current.has(sessionId)) {
        reconnectDividerPendingRef.current.delete(sessionId)
        const stamp = new Date().toTimeString().slice(0, 8)
        terminalRegistry
          .get(sessionId)
          ?.term.write(
            `\r\n\x1b[90m── ${stamp} ${tNow('term.session.reconnectedDivider')} ──\x1b[0m\r\n`
          )
      }
      useSessionStore.getState().updateStatus(sessionId, status, error, phase, cwd)
      /*
       * 断开时清掉该会话的染色。
       *
       * 断线遮罩是半透明的（bg-app/88），底下的染色行会透出来 ——
       * 用户看到的是「已经断了，还在报错」，实际上那些红行是断之前的历史输出。
       * 重连成功后的新行会照常重新染色。
       */
      if (status === 'disconnected' || status === 'error') {
        clearHighlight(sessionId)
        forgetZmodemState(sessionId)
        useTrzszStore.getState().clear(sessionId)
        // 断线后重连拿到的是全新 shell（回到 home），清掉旧目录但保留单调 seq
        resetSessionCwd(sessionId)
        // 会话没了，它上面探测到的远端端口也就没有意义了；留着只会在下次连同一台设备时
        // 显示一份可能已经过期的端口表 —— 重新探测一次的成本只有一条命令。
        useTunnelStore.getState().clearSessionDiscovery(sessionId)
      }
    })
    const offLatency = window.api.on.sessionLatency(({ sessionId, ms }) => {
      useSessionStore.getState().updateLatency(sessionId, ms)
    })
    const offTunnel = window.api.on.tunnelStatus((info) => {
      useTunnelStore.getState().applyRuntime(info)
    })
    // 自动重连进度：标签栏据此显示「N 秒后重连 / 第 x 次」
    const offReconnect = window.api.on.reconnect((e) => {
      useSessionStore.getState().applyReconnect(e)
    })
    const offDiag = window.api.on.diagProgress((e) => {
      useDiagStore.getState().applyProgress(e)
    })
    const offBatch = window.api.on.batchProgress((e) => {
      useBatchStore.getState().applyProgress(e)
    })
    const offMetrics = window.api.on.metrics((e) => {
      useMetricsStore.getState().applyEvent(e)
    })
    const offFwLog = window.api.on.fwLog((e) => {
      useFirmwareStore.getState().applyLog(e)
    })
    const offDiscover = window.api.on.discoverProgress((e) => {
      useDiscoveryStore.getState().applyProgress(e)
    })
    // 内置 TFTP 服务端日志：串口刷机引导条靠它显示 RRQ / 重传 / 完成
    const offTftpLog = window.api.on.tftpLog((e) => {
      useTftpStore.getState().applyLog(e)
    })
    // SFTP 上传/下载进度：这是进度条的数据入口，缺失时任务永远停在 pending
    const offTransfer = window.api.on.transferProgress((e) => {
      useSftpStore.getState().applyProgress(e)
    })
    /*
     * 传输记录变更信号：主进程只发「变了」，不发内容。
     * 面板自己重拉一次列表 —— 这样渲染层永远不持有与磁盘不同步的镜像。
     */
    const offRecordChanged = window.api.on.recordChanged(() => {
      useTransferStore.getState().applyChanged()
    })
    /*
     * 文件通道降级通知：远端没 sftp-server 时主进程会退回普通命令通道。
     * 这里只把结论记到会话上，让文件面板挂一个安静的角标 —— 降级本身
     * 完全由主进程决定，渲染层不参与判定。
     */
    const offSftpMode = window.api.on.sftpMode((e) => {
      useSftpStore.getState().setMode(e.sessionId, e.mode)
    })
    // 应用更新状态：主进程每次推全量快照，这里直接覆盖
    const offUpdate = window.api.on.updateStatus((e) => {
      useUpdateStore.getState().applyEvent(e)
    })
    /*
     * 用户点了系统通知：主进程已经把窗口提到前台，这里只做两件事 ——
     * 切到那个会话，并在标签上闪一下。
     *
     * 闪一下不是装饰：窗口被提到前台时用户的眼睛还在操作中心那一侧，
     * 切标签只是"内容变了"，闪一下才是"就是这一台"。
     */
    const offNotifyClick = window.api.on.notifyClick(({ sessionId }) => {
      useSessionStore.getState().setActive(sessionId)
      flashSession(sessionId)
    })
    /*
     * trzsz 传输状态：只喂状态条。
     *
     * 进度条本身不在这里 —— 它是普通终端文本，主进程已经把 writeToTerminal 的内容
     * 混进会话数据下发了（回滚、搜索、录制都能看到它）。这条通道只送「有没有在传、
     * 传哪个文件、多少」，避免渲染层再去解析那串带 \r 重绘的文本。
     */
    const offTrzszState = window.api.on.trzszState(({ sessionId, ...state }) => {
      useTrzszStore.getState().apply(sessionId, state)
      /*
       * 远端没装 trz/tsz：只在真的尝试过之后才提示（notice 由主进程判定，
       * 依据是 shell 报 command not found 或 uploadFiles 三秒没起来）。
       * 不主动探测是有意的 —— 每连一台机器多半秒，换一条几乎用不到的提示，不划算。
       */
      if (state.notice === 'no-remote-trz') {
        useToastStore.getState().push({
          kind: 'warning',
          title: tNow('common.app.noRemoteTrzTitle'),
          detail: tNow('common.app.noRemoteTrzDetail')
        })
      }
    })
    /*
     * ZMODEM 已在主进程跑完协议，这里只收状态快照与确认请求。
     * 确认队列放在 App 层注册，避免终端组分片尚未加载时丢掉第一次 sz/rz。
     */
    const offZmodemState = window.api.on.zmodemState((state) => applyZmodemState(state))
    const offZmodemConfirm = window.api.on.zmodemConfirm((event) => pushZmodemConfirm(event))
    const offStoreNotice = window.api.on.storeNotice((notice) => {
      useToastStore.getState().push({
        kind: 'warning',
        title:
          notice.kind === 'recovered-from-backup'
            ? tNow('common.store.recoveredTitle', { file: notice.fileName })
            : tNow('common.store.degradedTitle', { file: notice.fileName }),
        detail:
          notice.kind === 'recovered-from-backup'
            ? tNow('common.store.recoveredDetail')
            : tNow('common.store.degradedDetail', { code: notice.code ?? 'EACCES' })
      })
    })
    return () => {
      setSessionDataSink(null)
      offData()
      offStatus()
      offSftpMode()
      offLatency()
      offTunnel()
      offReconnect()
      offDiag()
      offBatch()
      offMetrics()
      offFwLog()
      offDiscover()
      offTftpLog()
      offTransfer()
      offUpdate()
      offNotifyClick()
      offTrzszState()
      offZmodemState()
      offZmodemConfirm()
      offStoreNotice()
      offRecordChanged()
    }
  }, [])
}
