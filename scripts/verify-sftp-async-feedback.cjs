/**
 * 异步操作即时反馈回归。
 *
 * 用户报的是一类问题：点了删除/打开/还原之后界面毫无反应，于是重复点击，
 * 结果发出多条 IPC、弹出多个系统保存框，或者把同一批配置写两遍。
 *
 * 本脚本分两层：
 *   1. 行为层：用 esbuild 打包真实的 sftpStore / backupStore，桩掉 IPC 与会话
 *      依赖，直接驱动 openEditor / cancelOpeningEditor / busyPaths / restore；
 *   2. 静态层：钉住三个文件树、主工作区、标签栏、备份/日志面板、上传弹窗
 *      对上述状态的订阅与呈现，防止「store 有状态、界面没接」。
 *
 * 用法：node scripts/verify-sftp-async-feedback.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')
const { readModuleSource } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tsc-verify')
fs.mkdirSync(OUT, { recursive: true })

let failed = 0
function check(name, ok, extra) {
  if (ok) console.log(`  ok   ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`)
  }
}

/* ------------------------------------------------------------------ *
 *  可推进的假时钟：只接管 store 里那一个 180ms 定时器
 * ------------------------------------------------------------------ */

const clock = { now: 0, nextId: 1, timers: new Map() }
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

function installClock() {
  globalThis.setTimeout = (fn, ms = 0) => {
    const id = clock.nextId++
    clock.timers.set(id, { fn, at: clock.now + ms })
    return id
  }
  globalThis.clearTimeout = (id) => {
    clock.timers.delete(id)
  }
}

function advance(ms) {
  clock.now += ms
  for (;;) {
    const due = [...clock.timers.entries()]
      .filter(([, t]) => t.at <= clock.now)
      .sort((a, b) => a[1].at - b[1].at)
    if (due.length === 0) break
    for (const [id, t] of due) {
      clock.timers.delete(id)
      t.fn()
    }
  }
}

function restoreClock() {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
}

/* ------------------------------------------------------------------ *
 *  IPC / store 依赖桩
 * ------------------------------------------------------------------ */

const harness = {
  begins: [],
  cancels: [],
  pendingReads: [],
  removes: [],
  pendingRemoves: [],
  renames: [],
  chmods: [],
  pendingChmods: [],
  restoreCalls: [],
  pendingRestores: []
}

function ok(data) {
  return Promise.resolve({ ok: true, data })
}

const STUBS = {
  '@/lib/ipc': `
    export async function call(promise) {
      try {
        const res = await promise
        return res && res.ok ? res.data : null
      } catch {
        return null
      }
    }
  `,
  './firmwareStore': `
    const state = { uploadTaskId: null, uploadedPath: null, markUploaded() {} }
    export const useFirmwareStore = { getState: () => state }
  `,
  '@/lib/taskNotify': `
    export function queueTransferNotify() {}
    export function notifyTask() {}
  `,
  './sessionStore': `
    export const useSessionStore = {
      getState: () => ({ sessions: globalThis.__verifySessions || [] })
    }
    export function pickSshSession() { return null }
  `
}

const stubPlugin = {
  name: 'async-feedback-stubs',
  setup(build) {
    for (const specifier of Object.keys(STUBS)) {
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
        path: specifier,
        namespace: 'async-stub'
      }))
    }
    build.onLoad({ filter: /.*/, namespace: 'async-stub' }, (args) => ({
      contents: STUBS[args.path],
      loader: 'js'
    }))
  }
}

async function bundle(entry, name) {
  const outfile = path.join(OUT, name)
  await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile,
    logLevel: 'error',
    tsconfig: path.join(ROOT, 'tsconfig.web.json'),
    plugins: [stubPlugin]
  })
  return require(outfile)
}

function installWindow() {
  globalThis.window = {
    api: {
      sftp: {
        beginReadText: (sessionId, filePath) => {
          harness.begins.push({ sessionId, path: filePath })
          return new Promise((resolve) => harness.pendingReads.push({ resolve, sessionId, filePath }))
        },
        cancelReadText: (streamId) => {
          harness.cancels.push(streamId)
          return ok(true)
        },
        remove: (sessionId, filePath) => {
          harness.removes.push(filePath)
          return new Promise((resolve) => harness.pendingRemoves.push({ resolve, filePath }))
        },
        rename: () => ok(true),
        chmod: (sessionId, filePath, mode) => {
          harness.chmods.push({ filePath, mode })
          return new Promise((resolve) => harness.pendingChmods.push({ resolve, filePath }))
        },
        list: () => ok([]),
        home: () => ok('/home/dev')
      },
      backups: {
        list: () => ok([]),
        restore: (backupId, sessionId, paths) => {
          harness.restoreCalls.push({ backupId, sessionId, paths })
          return new Promise((resolve) => harness.pendingRestores.push({ resolve, paths }))
        }
      }
    }
  }
}

function resetHarness() {
  harness.begins.length = 0
  harness.cancels.length = 0
  harness.pendingReads.length = 0
  harness.removes.length = 0
  harness.pendingRemoves.length = 0
  harness.renames.length = 0
  harness.chmods.length = 0
  harness.pendingChmods.length = 0
  harness.restoreCalls.length = 0
  harness.pendingRestores.length = 0
  clock.now = 0
  clock.timers.clear()
}

function read(rel) {
  return readModuleSource(ROOT, rel)
}

/* ------------------------------------------------------------------ *
 *  行为层
 * ------------------------------------------------------------------ */

async function runSftpStores(useSftpStore, busyPathKey) {
  const reset = () => {
    useSftpStore.setState({
      sessionId: 's1',
      remoteDir: '',
      remoteFiles: [],
      remoteLoading: false,
      editing: null,
      editorTabActive: false,
      editorDirty: false,
      editorReadMs: 0,
      editorCloseRequest: 0,
      pendingEditorOpen: null,
      openingEditor: null,
      busyPaths: [],
      openEditorSeq: 0
    })
    resetHarness()
  }

  const readResult = (streamId) => ({
    ok: true,
    data: {
      content: 'hello',
      encoding: 'utf-8',
      size: 5,
      received: 5,
      done: true,
      streamId,
      mode: 'gzip'
    }
  })

  /* 1. 0ms 占位 + 180ms slow */
  reset()
  const p1 = useSftpStore.getState().openEditor('s1', '/a.conf')
  const s1 = useSftpStore.getState()
  check(
    'openEditor 立即写入 openingEditor（slow=false）',
    s1.openingEditor?.sessionId === 's1' &&
      s1.openingEditor?.path === '/a.conf' &&
      s1.openingEditor?.slow === false,
    s1.openingEditor
  )
  check('openEditor 只发一条 beginReadText', harness.begins.length === 1, harness.begins.length)
  check('openEditor 启动一个慢速定时器', clock.timers.size === 1, clock.timers.size)
  advance(179)
  check('179ms 时仍不置 slow（小文件不闪遮罩）', useSftpStore.getState().openingEditor?.slow === false)
  advance(1)
  check('180ms 时置 slow', useSftpStore.getState().openingEditor?.slow === true)
  harness.pendingReads.shift().resolve(readResult('st-a'))
  await p1
  check(
    '成功后复位 openingEditor 并落入 editing',
    useSftpStore.getState().openingEditor === null &&
      useSftpStore.getState().editing?.path === '/a.conf'
  )
  check('成功后清掉慢速定时器', clock.timers.size === 0, clock.timers.size)

  /* 2. 同一目标重复触发只发一次 IPC */
  reset()
  const d1 = useSftpStore.getState().openEditor('s1', '/dup.conf')
  const d2 = useSftpStore.getState().openEditor('s1', '/dup.conf')
  check('重复双击同一目标只触发一次 beginReadText', harness.begins.length === 1, harness.begins.length)
  harness.pendingReads.shift().resolve(readResult('st-dup'))
  await Promise.all([d1, d2])

  /* 3. 取消：清占位/定时器，迟到结果只取消流、不覆盖旧文档 */
  reset()
  useSftpStore.setState({
    editing: {
      sessionId: 's1',
      path: '/old.conf',
      content: 'old',
      encoding: 'utf-8',
      size: 3,
      received: 3,
      loading: false,
      streamId: 'st-old'
    }
  })
  const c1 = useSftpStore.getState().openEditor('s1', '/late.conf')
  advance(200)
  useSftpStore.getState().cancelOpeningEditor()
  check(
    'cancelOpeningEditor 立即清占位',
    useSftpStore.getState().openingEditor === null
  )
  check('取消时清掉慢速定时器', clock.timers.size === 0, clock.timers.size)
  harness.pendingReads.shift().resolve(readResult('st-late'))
  await c1
  check(
    '迟到的读取只走 cancelReadText，不覆盖旧文档',
    harness.cancels.includes('st-late') &&
      useSftpStore.getState().editing?.path === '/old.conf' &&
      useSftpStore.getState().openingEditor === null,
    { cancels: harness.cancels, editing: useSftpStore.getState().editing?.path }
  )

  /* 4. closeEditor 同样清占位与定时器 */
  reset()
  const e1 = useSftpStore.getState().openEditor('s1', '/closing.conf')
  useSftpStore.getState().closeEditor()
  check('closeEditor 清掉打开中占位', useSftpStore.getState().openingEditor === null)
  check('closeEditor 清掉慢速定时器', clock.timers.size === 0, clock.timers.size)
  harness.pendingReads.shift().resolve(readResult('st-closing'))
  await e1
  check(
    '关闭后迟到的读取不得复活编辑器',
    useSftpStore.getState().editing === null && harness.cancels.includes('st-closing')
  )

  /* 5. 新请求覆盖旧请求：旧回包不碰新占位 */
  reset()
  const b1 = useSftpStore.getState().openEditor('s1', '/first.conf')
  const b2 = useSftpStore.getState().openEditor('s1', '/second.conf')
  check('后一次打开接管 openingEditor', useSftpStore.getState().openingEditor?.path === '/second.conf')
  harness.pendingReads.shift().resolve(readResult('st-first'))
  await b1
  check(
    '旧请求迟到时取消自己的流，但保留新占位',
    harness.cancels.includes('st-first') &&
      useSftpStore.getState().openingEditor?.path === '/second.conf'
  )
  harness.pendingReads.shift().resolve(readResult('st-second'))
  await b2
  check('新请求落地为 editing', useSftpStore.getState().editing?.path === '/second.conf')

  /* 6. 读取失败：保留旧文档，但必须复位占位 */
  reset()
  useSftpStore.setState({
    editing: {
      sessionId: 's1',
      path: '/keep.conf',
      content: 'keep',
      encoding: 'utf-8',
      size: 4,
      received: 4,
      loading: false,
      streamId: 'st-keep'
    }
  })
  const f1 = useSftpStore.getState().openEditor('s1', '/broken.conf')
  harness.pendingReads.shift().resolve({ ok: false, error: 'read failed' })
  await f1
  check(
    '读取失败复位占位且保留旧文档',
    useSftpStore.getState().openingEditor === null &&
      useSftpStore.getState().editing?.path === '/keep.conf' &&
      clock.timers.size === 0
  )

  /* 7. busyPaths：删除期间置位、finally 释放、重复删除不再发 IPC */
  reset()
  const r1 = useSftpStore.getState().removeRemote('/tmp/big')
  check(
    '删除开始即标记 busyPaths（带会话前缀）',
    useSftpStore.getState().busyPaths.includes(busyPathKey('s1', '/tmp/big')),
    useSftpStore.getState().busyPaths
  )
  const r2 = useSftpStore.getState().removeRemote('/tmp/big')
  await r2
  check('忙碌期间重复删除不再发 IPC', harness.removes.length === 1, harness.removes.length)
  harness.pendingRemoves.shift().resolve({ ok: true, data: true })
  await r1
  check(
    '删除成功后释放 busyPaths',
    useSftpStore.getState().busyPaths.length === 0,
    useSftpStore.getState().busyPaths
  )

  /* 8. 删除失败也必须释放（finally） */
  reset()
  const r3 = useSftpStore.getState().removeRemote('/tmp/fail')
  harness.pendingRemoves.shift().resolve({ ok: false, error: 'denied' })
  await r3
  check(
    '删除失败后仍释放 busyPaths',
    useSftpStore.getState().busyPaths.length === 0,
    useSftpStore.getState().busyPaths
  )

  /* 8b. 同名路径在另一会话不被误锁 */
  reset()
  const isoA = useSftpStore.getState().removeRemote('/tmp/same')
  useSftpStore.setState({ sessionId: 's2' })
  const isoB = useSftpStore.getState().removeRemote('/tmp/same')
  check(
    '同名路径在另一会话不被误锁',
    harness.removes.length === 2,
    harness.removes
  )
  for (const pending of [...harness.pendingRemoves]) {
    pending.resolve({ ok: true, data: true })
  }
  harness.pendingRemoves.length = 0
  await Promise.all([isoA, isoB])
  check(
    '两会话的 busyPaths 各自释放',
    useSftpStore.getState().busyPaths.length === 0,
    useSftpStore.getState().busyPaths
  )

  /* 9. 改权限异常也释放 */
  reset()
  const ch1 = useSftpStore.getState().chmodRemote('/tmp/mode', 0o644)
  check(
    '改权限开始即标记 busyPaths',
    useSftpStore.getState().busyPaths.includes(busyPathKey('s1', '/tmp/mode'))
  )
  harness.pendingChmods.shift().resolve({ ok: false, error: 'boom' })
  await ch1
  check(
    '改权限失败后仍释放 busyPaths',
    useSftpStore.getState().busyPaths.length === 0,
    useSftpStore.getState().busyPaths
  )
}

async function runBackupStore(useBackupStore) {
  const reset = () => {
    useBackupStore.setState({
      selectedId: 'b1',
      compareSessionId: 's1',
      restoring: false,
      restoringPaths: [],
      restoringBackupId: null,
      diffPath: null,
      detail: null
    })
    resetHarness()
  }

  globalThis.__verifySessions = [
    { id: 's1', status: 'connected', title: 'lab', host: '10.0.0.1' }
  ]

  /* 1. 还原中置位 + 路径列表 + 防重入 */
  reset()
  const p1 = useBackupStore.getState().restore(['/etc/a.conf'])
  check('restore 开始即置 restoring', useBackupStore.getState().restoring === true)
  check(
    'restoringPaths 记录本次目标',
    JSON.stringify(useBackupStore.getState().restoringPaths) === JSON.stringify(['/etc/a.conf']),
    useBackupStore.getState().restoringPaths
  )
  check(
    'restoringBackupId 记录来源备份',
    useBackupStore.getState().restoringBackupId === 'b1',
    useBackupStore.getState().restoringBackupId
  )
  const p2 = useBackupStore.getState().restore(['/etc/b.conf'])
  /*
   * 同步断言：restore 在第一个 await 之前就把 IPC 发出去了。
   * 不能先 await p2 —— 若防重入被改坏，p2 会挂在永不结算的桩上，
   * 而假定时器不占事件循环，Node 会静默退出（假绿）。
   */
  check('restoring 期间重入被忽略', harness.restoreCalls.length === 1, harness.restoreCalls.length)
  // 无论防重入是否被改坏，都把已发出的请求结算掉，再统一 await
  for (const pending of [...harness.pendingRestores]) {
    pending.resolve({ ok: true, data: { restored: 1, failed: [] } })
  }
  harness.pendingRestores.length = 0
  await Promise.all([p1, p2])
  check(
    '还原成功后复位 restoring / restoringPaths / restoringBackupId',
    useBackupStore.getState().restoring === false &&
      useBackupStore.getState().restoringPaths.length === 0 &&
      useBackupStore.getState().restoringBackupId === null
  )

  /* 2. 失败也必须复位 */
  reset()
  const p3 = useBackupStore.getState().restore(['/etc/c.conf'])
  harness.pendingRestores.shift().resolve({ ok: false, error: 'write failed' })
  await p3
  check(
    '还原失败后仍复位 restoring',
    useBackupStore.getState().restoring === false &&
      useBackupStore.getState().restoringPaths.length === 0 &&
      useBackupStore.getState().restoringBackupId === null
  )
}

/* ------------------------------------------------------------------ *
 *  静态层：界面真的订阅了这些状态
 * ------------------------------------------------------------------ */

function runStaticChecks() {
  const store = read('src/renderer/src/stores/sftpStore.ts')
  check(
    'sftpStore 慢速阈值为 180ms',
    /OPEN_EDITOR_SLOW_MS\s*=\s*180/.test(store)
  )
  check(
    'openEditor 有同目标去重（openingEditor 相同直接 return）',
    /const opening = get\(\)\.openingEditor[\s\S]{0,120}?opening\.sessionId === sessionId && opening\.path === path\) return/.test(
      store
    )
  )
  check(
    'openEditor 用 finally 清理本次 seq 的占位与定时器',
    /finally \{[\s\S]{0,260}?get\(\)\.openEditorSeq === seq[\s\S]{0,120}?clearOpeningEditorTimer\(\)[\s\S]{0,60}?openingEditor: null/.test(
      store
    )
  )
  check(
    'cancelOpeningEditor 递增 seq 并复位',
    /cancelOpeningEditor: \(\) => \{[\s\S]{0,200}?openEditorSeq: s\.openEditorSeq \+ 1, openingEditor: null/.test(
      store
    )
  )
  check(
    '删除/改名/改权限都在 finally 释放 busyPaths',
    (store.match(/finally \{\s*get\(\)\.setPathBusy\(sessionId, path, false\)/g) || []).length >= 3
  )
  check(
    'busyPaths 按 sessionId 隔离，并在会话关闭时清理',
    /export function busyPathKey\(sessionId: string, path: string\): string/.test(store) &&
      /s\.busyPaths\.includes\(key\)/.test(store) &&
      /state\.openingEditor\?\.sessionId === sessionId\) state\.cancelOpeningEditor\(\)/.test(
        store
      ) &&
      /busyPaths\.filter\(\(key\) => !key\.startsWith\(prefix\)\)/.test(store)
  )

  const explorer = read('src/renderer/src/components/files/FileExplorer.tsx')
  check(
    'FileExplorer 订阅 openingEditor / busyPaths',
    /useSftpStore\(\(s\) => s\.openingEditor\)/.test(explorer) &&
      /useSftpStore\(\(s\) => s\.busyPaths\)/.test(explorer)
  )
  check(
    'FileExplorer 忙碌行显示转圈并拦截双击/右键',
    /rowLocked \? \(\s*<Loader2/.test(explorer) &&
      /onDoubleClick=\{\(\) => \{\s*if \(rowLocked\) return/.test(explorer) &&
      /onContextMenu=\{\(e\) => \{\s*if \(rowLocked\)/.test(explorer)
  )
  check(
    'FileExplorer 删除/改名走 busy try-finally',
    /setPathBusy\(sessionId, target\.path, true\)[\s\S]{0,700}?finally \{\s*setPathBusy\(sessionId, target\.path, false\)/.test(
      explorer
    )
  )

  const remotePane = read('src/renderer/src/components/files/RemotePane.tsx')
  check(
    'RemotePane 订阅 openingEditor / busyPaths 并拦截双击',
    /useSftpStore\(\(s\) => s\.openingEditor\)/.test(remotePane) &&
      /useSftpStore\(\(s\) => s\.busyPaths\)/.test(remotePane) &&
      /onDoubleClick=\{\(\) => \{\s*if \(isBusy\) return/.test(remotePane)
  )

  const tree = read('src/renderer/src/components/files/SessionFileTree.tsx')
  check(
    'SessionFileTree 行订阅 openingEditor / busyPaths',
    /useSftpStore\(\(s\) => s\.openingEditor\)/.test(tree) &&
      /useSftpStore\(\(s\) => s\.busyPaths\.includes\(busyPathKey\(sessionId, file\.path\)\)\)/.test(
        tree
      )
  )
  check(
    'SessionFileTree 删除/改名/改权限走 busy try-finally',
    /setPathBusy\(sessionId, file\.path, true\)[\s\S]{0,1600}?finally \{\s*setPathBusy\(sessionId, file\.path, false\)/.test(
      tree
    )
  )

  const main = read('src/renderer/src/components/layout/MainWorkspace.tsx')
  check(
    'MainWorkspace 仅在 slow 时显示打开中占位，并可取消（双栏面板打开时铺满全宽）',
    /openingEditor\?\.slow && \(/.test(main) &&
      /cancelOpeningEditor/.test(main) &&
      /files\.ui\.openingFile/.test(main) &&
      /z-40 flex items-center justify-center bg-app/.test(main) &&
      /sftpPanelOpen \? 'panel-shell fixed inset-x-0' : 'absolute inset-0'/.test(main)
  )
  check(
    'RemoteEditor 懒加载占位改为 Loader2 + editor.loading',
    /items-center justify-center gap-2 bg-app text-xs text-ink-3[\s\S]{0,260}?Loader2[\s\S]{0,200}?editor\.loading/.test(
      main
    )
  )

  const tabBar = read('src/renderer/src/components/layout/TabBar.tsx')
  check(
    'TabBar 首开占位标签显示转圈并可取消',
    /__editor_opening__/.test(tabBar) &&
      /!editing && openingEditor\?\.slow/.test(tabBar) &&
      /cancelOpeningEditor/.test(tabBar)
  )

  const editorDir = path.join(ROOT, 'src/renderer/src/components/files/remoteEditor')
  const editor = [
    read('src/renderer/src/components/files/RemoteEditor.tsx'),
    ...(fs.existsSync(editorDir)
      ? fs
          .readdirSync(editorDir)
          .sort()
          .filter((name) => /\.(ts|tsx)$/.test(name))
          .map((name) => read(path.join('src/renderer/src/components/files/remoteEditor', name)))
      : [])
  ].join('\n')
  check(
    'RemoteEditor 在 sftp 模式补充直读通道提示',
    /loading && readMode === 'sftp'/.test(editor) &&
      /editor\.sftpChannel/.test(editor) &&
      /editor\.sftpChannelTitle/.test(editor)
  )

  const backupStore = read('src/renderer/src/stores/backupStore.ts')
  check(
    'backupStore.restore 有重入保护与 finally 复位',
    /if \(get\(\)\.restoring\) return/.test(backupStore) &&
      /restoringBackupId: selectedId/.test(backupStore) &&
      /finally \{\s*set\(\{ restoring: false, restoringPaths: \[\], restoringBackupId: null \}\)/.test(
        backupStore
      )
  )

  const backupPanel = readModuleSource(ROOT, 'src/renderer/src/components/backup/BackupPanel.tsx', [
    'src/renderer/src/components/backup/panel'
  ])
  check(
    'BackupPanel 顶部刷新接 loading 并旋转/禁用',
    /useBackupStore\(\(s\) => s\.loading\)/.test(backupPanel) &&
      /RefreshCw size=\{14\} className=\{cn\(loading && 'animate-spin'\)\}/.test(backupPanel) &&
      /disabled=\{loading\}/.test(backupPanel)
  )
  check(
    'BackupPanel 还原按钮在 restoring 期间禁用并显示还原中',
    /restoringPaths/.test(backupPanel) &&
      /restoringBackupId === detail\.id/.test(backupPanel) &&
      /panel\.backup\.restoring/.test(backupPanel) &&
      /disabled=\{f\.content === undefined \|\| !compareSessionId \|\| restoring\}/.test(backupPanel)
  )

  const logs = read('src/renderer/src/components/panels/SessionLogsPanel.tsx')
  check(
    'SessionLogsPanel 导出按钮有行级 exportingPath + Loader2 + finally',
    /const \[exportingPath, setExportingPath\]/.test(logs) &&
      /setExportingPath\(log\.path\)[\s\S]{0,900}?finally \{[\s\S]{0,120}?setExportingPath\(null\)/.test(
        logs
      ) &&
      /exportingPath === log\.path \? \([\s\S]{0,160}?Loader2/.test(logs)
  )
  check(
    'SessionLogsPanel 回放 Suspense 有居中占位',
    /panel\.logs\.playerLoading/.test(logs) && /<Suspense[\s\S]{0,300}?Loader2/.test(logs)
  )

  const hook = read('src/renderer/src/components/files/useUploadTarget.ts')
  check(
    'useUploadTarget 先开弹窗再异步解析，且带 resolvingDir',
    /setOpen\(true\)[\s\S]{0,400}?setResolvingDir\(!explicit\)|setResolvingDir\(!explicit\)[\s\S]{0,400}?setOpen\(true\)/.test(
      hook
    ) &&
      /resolvingDir,/.test(hook) &&
      /requestSeqRef/.test(hook)
  )

  const dlg = read('src/renderer/src/components/files/UploadTargetDialog.tsx')
  check(
    'UploadTargetDialog 尊重用户已输入的落点',
    /touchedRef/.test(dlg) &&
      /if \(resolvingDir \|\| touchedRef\.current\) return/.test(dlg) &&
      /resolvingDir/.test(dlg) &&
      /disabled=\{busy \|\| \(resolvingDir && !inputTarget\)\}/.test(dlg)
  )
}

/* ------------------------------------------------------------------ *
 *  入口
 * ------------------------------------------------------------------ */

async function main() {
  installClock()
  installWindow()
  try {
    console.log('[行为] sftpStore 打开编辑器 / 行级忙碌态')
    const { useSftpStore, busyPathKey } = await bundle(
      'src/renderer/src/stores/sftpStore.ts',
      'sftp-store.cjs'
    )
    await runSftpStores(useSftpStore, busyPathKey)

    console.log('\n[行为] backupStore 还原防重入')
    const { useBackupStore } = await bundle(
      'src/renderer/src/stores/backupStore.ts',
      'backup-store.cjs'
    )
    await runBackupStore(useBackupStore)

    console.log('\n[静态] 界面接线与兜底结构')
    runStaticChecks()
  } finally {
    restoreClock()
  }

  console.log(`\n${failed === 0 ? '异步反馈回归全部通过' : `${failed} 项失败`}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
  restoreClock()
  console.error('校验异常:', err)
  process.exit(2)
})
