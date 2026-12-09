import { terminalRegistry, useSessionStore } from '@/stores/sessionStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useDiagStore } from '@/stores/diagStore'
import { useBatchStore } from '@/stores/batchStore'
import { useProfileStore } from '@/stores/profileStore'
import { useMetricsStore } from '@/stores/metricsStore'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { useDiscoveryStore } from '@/stores/discoveryStore'
import { useBackupStore } from '@/stores/backupStore'
import { useUiStore } from '@/stores/uiStore'
import { useLayoutStore } from '@/stores/layoutStore'
import { tNow } from '@/i18n'

declare const __ZM_TEST__: boolean | undefined

/* ------------------------------------------------------------------ *
 *  自动化测试钩子（仅在 ZM_TEST=1 的验证构建里挂载）
 *
 *  由 App.tsx 以副作用 import 引入：模块求值即挂载，时机与拆分前
 *  「App 模块求值末尾」一致（都早于首次渲染）。
 * ------------------------------------------------------------------ */
if (__ZM_TEST__ && typeof window !== 'undefined') {
  ;(window as unknown as { __lazy_test?: unknown }).__lazy_test = {
    stores: {
      sftp: useSftpStore,
      diag: useDiagStore,
      batch: useBatchStore,
      profile: useProfileStore,
      metrics: useMetricsStore,
      firmware: useFirmwareStore,
      discovery: useDiscoveryStore,
      backup: useBackupStore,
      /* 压测要高频开关命令中心、切活动栏视图，直接在 store 层驱动最省事件开销 */
      ui: useUiStore,
      layout: useLayoutStore
    },
    /* 终端实例注册表：让验证脚本能读到 xterm 的 buffer 文本。
     * 仅在 ZM_TEST 构建里挂载，生产构建没有这个全局。 */
    terminals: terminalRegistry,
    setters: {
      sftpSet: (v: boolean) => useSftpStore.setState({ open: v }),
      diagSet: (v: boolean) => useDiagStore.setState({ panelOpen: v }),
      batchSet: (v: boolean) => useBatchStore.setState({ panelOpen: v }),
      profileSet: (v: boolean) => useProfileStore.setState({ panelOpen: v }),
      metricsSet: (v: boolean) => useMetricsStore.setState({ panelOpen: v }),
      firmwareSet: (v: boolean) => useFirmwareStore.setState({ panelOpen: v }),
      discoverySet: (v: boolean) => useDiscoveryStore.setState({ panelOpen: v }),
      backupSet: (v: boolean) => useBackupStore.setState({ panelOpen: v })
    },
    probeStartup: () => ({
      panelModulesEvaluated: (window as unknown as { __panelModules?: string[] })?.__panelModules ?? [],
      hasAnyPanelGlobals:
        typeof (window as unknown as { __panelLoaded?: unknown }).__panelLoaded !== 'undefined'
    }),
    /*
     * 造几个假会话，只为量标签条几何。
     *
     * 冒烟环境没有真实 SSH 服务器，标签栏永远是空的 —— 而「标签在绿栏里不满格」
     * 恰恰只有在有标签时才看得见。所以这里直接往 store 里塞几条已连接状态的会话，
     * 标签就会照常渲染。不写数据库、不发 IPC，纯内存。
     */
    seedTabs: (n = 3) =>
      useSessionStore.setState({
        sessions: Array.from({ length: n }, (_, i) => ({
          id: `smoke-tab-${i}`,
          connectionId: `smoke-conn-${i}`,
          connectionName: tNow('common.app.smokeDevice', { index: i + 1 }),
          host: `192.168.1.${10 + i}`,
          username: 'root',
          kind: 'ssh' as const,
          target: `root@192.168.1.${10 + i}`,
          title: tNow('common.app.smokeDevice', { index: i + 1 }),
          status: 'connected' as const,
          cols: 120,
          rows: 32,
          createdAt: Date.now()
        })),
        activeId: 'smoke-tab-0'
      })
  }
}
