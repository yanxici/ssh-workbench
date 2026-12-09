/**
 * Batch A 用户体验回归守卫。
 *
 * 这些交互大多没有可单独启动的纯函数入口，靠 tsc 只能证明类型没断，
 * 不能证明「点击、键盘、状态点、静音广播」这些关键路径还在。
 * 这里用源码级断言把每条验收点钉住，并在失败时同时报文件与行号。
 */
const fs = require('node:fs')
const path = require('node:path')
const { collectModuleFiles } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
let failed = 0

const EXTRA_DIRS = {
  'src/renderer/src/components/ui/index.tsx': ['src/renderer/src/components/ui'],
  'src/renderer/src/components/layout/WelcomeQuickLaunch.tsx': [
    'src/renderer/src/components/layout/welcome',
  ],
}

function check(file, needle, label) {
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
check('src/renderer/src/components/layout/TabBar.tsx', 'requestCloseEditor()', '编辑器中键保留脏关闭保护')
check('src/renderer/src/components/layout/TabBar.tsx', 'connectionColorById', '连接颜色联动标签指示条')
check('src/renderer/src/components/layout/TabBar.tsx', 'filteredSwitchItems', '标签切换器过滤')
check('src/renderer/src/components/layout/TabBar.tsx', "common.tab.paneCount", '切换器显示分屏格数')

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
check('src/renderer/src/components/ui/index.tsx', "onMouseEnter={() => onPause(toast.id)}", 'Toast 绑定暂停事件')
check('src/renderer/src/components/ui/index.tsx', "common.toast.copy", '错误 Toast 一键复制')

group('A6 欢迎页与密度')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'parseSshCommand', 'Quick Connect 复用主进程解析')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'welcome.quickConnect.placeholder', 'Quick Connect 输入框')
check('src/renderer/src/components/layout/WelcomeQuickLaunch.tsx', 'welcome.recent.openFiles', '最近连接悬停动作')
check('src/shared/types.ts', 'uiDensity', '密度设置持久化类型')
check('src/renderer/src/App.tsx', 'data-density', '根容器密度属性')
check('src/renderer/src/styles/index.css', "[data-density='standard'] .conn-row-cv", '标准密度连接行')
check('src/renderer/src/styles/index.css', "[data-density='standard'] .file-row-cv", '标准密度文件行')

if (failed > 0) {
  console.error(`\nBatch A UI 守卫失败：${failed} 项`)
  process.exit(1)
}
console.log('\nBatch A UI 守卫通过')
