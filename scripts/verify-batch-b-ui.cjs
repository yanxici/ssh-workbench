/** Batch B 文件树 / 终端 / 编辑器联动回归守卫。 */
const fs = require('node:fs')
const path = require('node:path')
const { collectModuleFiles } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
let failed = 0

const EXTRA_DIRS = {
  'src/preload/index.ts': ['src/preload/api'],
  'src/renderer/src/components/files/TransferProgressDock.tsx': [
    'src/renderer/src/components/files/transferDock',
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

group('B1 文件过滤')
check('src/renderer/src/components/files/FileFilterBar.tsx', "'/'", '斜杠快捷键')
check('src/renderer/src/i18n/locales/files.ts', 'files.ui.filterNoMatch', '过滤无结果提示')
checkAbsent('src/renderer/src/components/files/FileFilterBar.tsx', 'window.api.sftp', '过滤条不得发 SFTP 请求')
check('src/renderer/src/components/files/FileExplorer.tsx', 'filteredRows', '侧栏按已加载行过滤')
check('src/renderer/src/components/files/RemotePane.tsx', 'visibleFiles', '双栏按已加载文件过滤')
check('src/renderer/src/components/files/SessionFileTree.tsx', 'filterNeedle', '会话树按已加载节点过滤')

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
check('src/renderer/src/components/files/SessionFileTree.tsx', 'openWithLocal', '会话树菜单入口')
check('src/renderer/src/components/files/TransferProgressDock.tsx', 'scanningDirs', '目录扫描状态')

if (failed > 0) {
  console.error(`\nBatch B 守卫失败：${failed} 项`)
  process.exit(1)
}
console.log('\nBatch B 守卫通过')
