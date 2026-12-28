/**
 * Batch A / B / C 用户体验回归守卫（合并版）。
 *
 * 覆盖状态栏、活动栏、标签栏、分屏、Toast、欢迎页与密度（Batch A），
 * 文件过滤、终端路径联动、拖拽与重连分割线、编辑器、本机打开与扫描状态（Batch B），
 * 超大只读日志、串口增强与工作区快照（Batch C）。
 */
const fs = require('node:fs')
const path = require('node:path')
const { collectModuleFiles } = require('./lib/read-module.cjs')
const { readAllStyles } = require('./lib/read-styles.cjs')

const ROOT = path.join(__dirname, '..')
let failed = 0

const EXTRA_DIRS = {
  'src/renderer/src/components/ui/index.tsx': ['src/renderer/src/components/ui'],
  'src/renderer/src/components/layout/WelcomeQuickLaunch.tsx': [
    'src/renderer/src/components/layout/welcome',
  ],
  'src/preload/index.ts': ['src/preload/api'],
  'src/renderer/src/components/files/TransferProgressDock.tsx': [
    'src/renderer/src/components/files/transferDock',
  ],
  'src/renderer/src/components/terminal/SerialBootBar.tsx': [
    'src/renderer/src/components/terminal/serialBoot',
  ],
}

function check(file, needle, label) {
  if (file.endsWith('.css')) {
    const text = readAllStyles(ROOT, file)
    const index = text.indexOf(needle)
    if (index >= 0) {
      const line = text.slice(0, index).split('\n').length
      console.log(`  ok  ${label} (${file}:${line})`)
      return
    }
    failed++
    console.error(`  FAIL ${label} — 缺少 ${JSON.stringify(needle)} (${file})`)
    return
  }
  for (const rel of collectModuleFiles(ROOT, file, EXTRA_DIRS[file])) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    const index = text.indexOf(needle)
    if (index >= 0) {
      const line = text.slice(0, index).split('\n').length
      console.log(`  ok  ${label} (${rel}:${line})`)
      return
    }
  }
  failed++
  console.error(`  FAIL ${label} — 缺少 ${JSON.stringify(needle)} (${file})`)
}

function checkWithDir(file, dir, needle, label) {
  for (const rel of collectModuleFiles(ROOT, file, [dir])) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    const index = text.indexOf(needle)
    if (index >= 0) {
      const line = text.slice(0, index).split('\n').length
      console.log(`  ok  ${label} (${rel}:${line})`)
      return
    }
  }
  failed++
  console.error(`  FAIL ${label} — 缺少 ${JSON.stringify(needle)} (${file} + ${dir}/*)`)
}

function checkAbsent(file, needle, label) {
  for (const rel of collectModuleFiles(ROOT, file, EXTRA_DIRS[file])) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    const index = text.indexOf(needle)
    if (index >= 0) {
      failed++
      const line = text.slice(0, index).split('\n').length
      console.error(`  FAIL ${label} — 不应出现 ${JSON.stringify(needle)} (${rel}:${line})`)
      return
    }
  }
  console.log(`  ok  ${label} (${file})`)
}

function group(name) {
  console.log(`\n[${name}]`)
}

group('A1 状态栏')
check('src/renderer/src/components/layout/StatusBar.tsx', 'window.api.clip.write(session.target)', '地址单击复制走 preload')
checkAbsent('src/renderer/src/components/layout/StatusBar.tsx', 'navigator.clipboard', '状态栏不得使用 navigator.clipboard')
check('src/renderer/src/components/layout/StatusBar.tsx', 'onClick={() => reconnect(session.id)}', '断线胶囊点击重连')
check('src/renderer/src/components/layout/StatusBar.tsx', 'SERIAL_BAUD_PRESETS', '串口波特率预设气泡')
check('src/renderer/src/components/layout/StatusBar.tsx', 'window.api.session.setBaud', '波特率不断连切换')
check('src/renderer/src/components/layout/StatusBar.tsx', 'useTunnelStore', '端口转发后台胶囊')
check('src/renderer/src/components/layout/StatusBar.tsx', 'useMetricsStore', '资源监控后台胶囊')
check('src/renderer/src/components/layout/StatusBar.tsx', 'useTftpStore', 'TFTP 后台胶囊')

group('A2 活动栏')
check('src/renderer/src/components/layout/ActivityBar.tsx', 'aria-expanded={open}', '工具菜单可点击展开')
check('src/renderer/src/components/layout/ActivityBar.tsx', "e.key === 'Escape'", 'Esc 关闭工具菜单')
check('src/renderer/src/components/layout/ActivityBar.tsx', 'common.activity.backgroundRunning', '工具后台运行状态点')
check('src/renderer/src/components/layout/ActivityBar.tsx', 'activeTunnelCount', '隧道活跃状态点')

group('A3 标签栏')
check('src/renderer/src/components/layout/TabBar.tsx', 'onAuxClick', '中键关闭')
// 多标签后中键/关闭按钮走 requestCloseEditorTab(key)（脏则先弹确认），实现在 tabBar/EditorTabs.tsx
check('src/renderer/src/components/layout/TabBar.tsx', 'requestCloseEditorTab(key)', '编辑器中键保留脏关闭保护')
check('src/renderer/src/components/layout/TabBar.tsx', 'connectionColorById', '连接颜色联动标签指示条')
check('src/renderer/src/components/layout/TabBar.tsx', 'filteredSwitchItems', '标签切换器过滤')
check('src/renderer/src/components/layout/TabBar.tsx', 'common.tab.paneCount', '切换器显示分屏格数')

group('A4 分屏')
check('src/renderer/src/stores/splitStore.ts', 'zoomedPaneByTab', '单格临时最大化状态')
check('src/renderer/src/stores/splitStore.ts', 'toggleZoomPane', '最大/还原动作')
check('src/renderer/src/stores/splitStore.ts', 'syncMutedIds', '单格同步静音状态')
check('src/renderer/src/components/terminal/TerminalView.tsx', 'split.syncMutedIds[id] !== true', '广播跳过静音格')
check('src/renderer/src/components/layout/MainWorkspace.tsx', "t('common.workspace.zoomPane')", '微顶栏最大化按钮')
check('src/renderer/src/components/layout/MainWorkspace.tsx', "t('common.workspace.muteSync')", '微顶栏同步静音按钮')

group('A5 Toast')
check('src/renderer/src/stores/toastStore.ts', 'pauseDismiss', 'Toast 悬停暂停')
check('src/renderer/src/stores/toastStore.ts', 'resumeDismiss', 'Toast 移开恢复')
check('src/renderer/src/components/ui/index.tsx', 'onMouseEnter={() => onPause(toast.id)}', 'Toast 绑定暂停事件')
check('src/renderer/src/components/ui/index.tsx', 'common.toast.copy', '错误 Toast 一键复制')

group('A6 欢迎页与密度')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'parseSshCommand', 'Quick Connect 复用主进程解析')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'welcome.quickConnect.placeholder', 'Quick Connect 输入框')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'welcome.recent.openFiles', '最近连接悬停动作')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'scroll-thin', '欢迎页复用细滚动条')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'min-h-full', '欢迎页安全纵向居中')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'grid-cols-5', '5 张快捷卡一行排布')
checkAbsent(
  'src/renderer/src/components/layout/WelcomeQuickLaunch.tsx',
  'items-center justify-center overflow-y-auto',
  '欢迎页不得用 flex 居中直接挂滚动（会裁切顶部）'
)
check('src/shared/types.ts', 'uiDensity', '密度设置持久化类型')
check('src/renderer/src/App.tsx', 'data-density', '根容器密度属性')
check('src/renderer/src/styles/index.css', "[data-density='standard'] .conn-row-cv", '标准密度连接行')
check('src/renderer/src/styles/index.css', "[data-density='standard'] .file-row-cv", '标准密度文件行')

group('B1 文件过滤')
check('src/renderer/src/components/files/FileFilterBar.tsx', "'/'", '斜杠快捷键')
check('src/renderer/src/i18n/locales/files.ts', 'files.ui.filterNoMatch', '过滤无结果提示')
checkAbsent('src/renderer/src/components/files/FileFilterBar.tsx', 'window.api.sftp', '过滤条不得发 SFTP 请求')
check('src/renderer/src/components/files/FileExplorer.tsx', 'filteredRows', '侧栏按已加载行过滤')
check('src/renderer/src/components/files/RemotePane.tsx', 'visibleFiles', '双栏按已加载文件过滤')

group('B2 终端路径联动')
check('src/renderer/src/components/terminal/TerminalView.tsx', 'selectionAsRemotePath', '绝对 POSIX 路径识别')
check('src/renderer/src/components/terminal/TerminalView.tsx', 'openPathEditor', '用编辑器打开路径')
check('src/renderer/src/components/terminal/TerminalView.tsx', 'revealInFiles', '在文件面板定位')
check('src/renderer/src/components/terminal/TerminalView.tsx', 'downloadTo(sessionId, [selectionPath])', '下载选中路径')

group('B3 拖拽与重连分割线')
check('src/renderer/src/components/terminal/TerminalView.tsx', 'terminal.drop.overlay.title', '拖拽中央落点提示')
check('src/renderer/src/App.tsx', 'reconnectedDivider', '重连成功时间分割线')
check('src/renderer/src/App.tsx', 'toTimeString().slice(0, 8)', '分割线 HH:mm:ss')

group('B4 编辑器')
check('src/renderer/src/stores/sftpStore.ts', 'MAX_EDITOR_TABS = 5', '编辑器标签上限 5')
check('src/renderer/src/stores/sftpStore.ts', 'upsertEditorTab', '多文件标签登记')
check('src/renderer/src/components/layout/TabBar.tsx', 'editorTabs.map', '标题栏渲染多文件标签')
checkWithDir('src/renderer/src/components/files/RemoteEditor.tsx', 'src/renderer/src/components/files/remoteEditor', 'onReload', '编辑器重新加载按钮')
checkWithDir('src/renderer/src/components/files/RemoteEditor.tsx', 'src/renderer/src/components/files/remoteEditor', 'configHighlightExtension', '小配置文件轻量着色')
checkWithDir('src/renderer/src/components/files/RemoteEditor.tsx', 'src/renderer/src/components/files/remoteEditor', '2 * 1024 * 1024', '2MB 以上跳过语法着色')
checkWithDir(
  'src/renderer/src/components/files/RemoteEditor.tsx',
  'src/renderer/src/components/files/remoteEditor',
  'data-editor-conflict-bar',
  '保存前远端变更三态确认'
)
check('src/main/ssh/sftpManager.ts', 'async stat(', '远端 stat')

group('B5 本机打开与扫描状态')
check('src/shared/ipc.ts', 'SFTP_OPEN_LOCAL', '开本地程序 IPC 常量')
check('src/shared/ipcContract.ts', "'sftp:open-local'", 'IPC 契约')
check('src/main/ipc/handle.ts', "'sftp:open-local'", 'IPC 中文错误标题')
check('src/preload/index.ts', 'openWithLocal', 'preload 桥')
check('src/main/ipc/sftp.ts', 'mkdtempSync', '隔离临时目录')
check('src/main/ipc/sftp.ts', 'shell.openPath', '系统默认程序打开')
check('src/renderer/src/components/files/FileExplorer.tsx', 'openWithLocal', '侧栏菜单入口')
check('src/renderer/src/components/files/RemotePane.tsx', 'openWithLocal', '双栏菜单入口')
check('src/renderer/src/components/files/TransferProgressDock.tsx', 'scanningDirs', '目录扫描状态')

group('C1 超大只读日志')
check('src/shared/ipc.ts', 'SFTP_READ_RANGE', '按窗口读取 IPC')
check('src/main/ssh/sftpManager.ts', 'async readRange(', '主进程范围读取')
check('src/renderer/src/stores/sftpStore.ts', 'LARGE_LOG_LIMIT = 32 * 1024 * 1024', '32MB 阈值')
checkAbsent(
  'src/renderer/src/stores/sftpStore.ts',
  'LARGE_LOG_LIMIT = 64 * 1024 * 1024',
  '大日志阈值不得放宽'
)
check('src/renderer/src/stores/sftpStore.ts', 'LARGE_LOG_WINDOW = 1024 * 1024', '1MB 窗口')
check(
  'src/renderer/src/stores/sftpStore.ts',
  'while (chars > LARGE_LOG_BUFFER_MAX && n > 1)',
  '向上加载保留顶部窗口（超上限从尾部裁行）'
)
checkAbsent(
  'src/renderer/src/stores/sftpStore.ts',
  '.slice(-LARGE_LOG_BUFFER_MAX)',
  '向上加载不得裁掉新顶部'
)
check('src/renderer/src/components/files/LargeLogView.tsx', 'appendLargeLogTail', '实时 Tail')
check('src/renderer/src/components/files/LargeLogView.tsx', 'data-large-log-view', '大日志视图')
check('src/renderer/src/components/layout/MainWorkspace.tsx', 'LargeLogView', '工作区接入大日志视图')

group('C2 串口增强')
check('src/renderer/src/stores/serialMonitorStore.ts', 'SERIAL_ALERT_KEYWORDS', '关键字清单')
check('src/renderer/src/stores/serialMonitorStore.ts', 'stampSerialChunk', '行首毫秒时间戳')
check('src/renderer/src/App.tsx', 'recordData(sessionId, data)', '串口数据入口计数')
check('src/renderer/src/components/terminal/SerialBootBar.tsx', 'toggleTimestamp', '时间戳开关')
check('src/renderer/src/components/terminal/SerialBootBar.tsx', 'serial-keyword-search', '关键字定位')

group('C3 工作区快照')
check('src/shared/types.ts', 'WorkspaceSnapshot', '快照类型')
check('src/renderer/src/stores/workspaceSnapshotStore.ts', 'saveCurrent', '保存当前工作区')
check(
  'src/renderer/src/stores/workspaceSnapshotStore.ts',
  'splitLayout: { ...existingLayout, ...snapshot.splitLayout }',
  '恢复分屏树'
)
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'welcome.snapshot.title', '欢迎页快照入口')
check('src/renderer/src/components/layout/TabBar.tsx', 'restoreSnapshot', '标签切换器快照入口')
check('src/renderer/src/stores/workspaceSnapshotStore.ts', 'connectionIds', '只存连接 id')
checkAbsent(
  'src/renderer/src/components/layout/TabBar.tsx',
  'workspaceSnapshots ?? []',
  'TabBar selector 不得返回新空数组（防 React #185）'
)
checkAbsent(
  'src/renderer/src/components/layout/WelcomeQuickLaunch.tsx',
  'workspaceSnapshots ?? []',
  'WelcomeQuickLaunch selector 不得返回新空数组（防 React #185）'
)

if (failed > 0) {
  console.error(`\nBatch UI 守卫失败：${failed} 项`)
  process.exit(1)
}
console.log('\nBatch UI 守卫通过')
