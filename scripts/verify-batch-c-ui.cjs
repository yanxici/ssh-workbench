/** Batch C 大日志、串口监控与工作区快照回归守卫。 */
const fs = require('node:fs')
const path = require('node:path')
const { collectModuleFiles } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
let failed = 0

const EXTRA_DIRS = {
  'src/renderer/src/components/terminal/SerialBootBar.tsx': [
    'src/renderer/src/components/terminal/serialBoot',
  ],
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
  console.error(`\nBatch C 守卫失败：${failed} 项`)
  process.exit(1)
}
console.log('\nBatch C 守卫通过')
