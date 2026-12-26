/**
 * 文件/编辑器同步缺陷回归：钉住 7 个已修复的使用现场问题。
 *
 * 覆盖：
 *   1. 保存期间继续输入，脏标记不能被误清（RemoteEditor.doSave 快照比对）
 *   2. 切换文件读取途中编辑当前文档，不能被迟到结果覆盖（openEditor 脏守卫）
 *   3. 流式大文件读完后 store.loading 必须归位，否则保存被判「还在加载」
 *   4. SFTP 下载空目录要在本地建出目标目录
 *   5. Shell 模式 beginReadText 的 size 必须是远端真实字节数（GBK 不误报冲突）
 *   6. Shell 模式 readRange 必须按原始字节解码（GBK 大日志不乱码）
 *   7. 本地目录导航按序号只认最后一次（快速切换不回跳）
 *
 * 用法：node scripts/verify-file-sync-bugfix.cjs
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const esbuild = require('esbuild')
const ts = require('typescript')
const vm = require('node:vm')
const { EditorState } = require('@codemirror/state')
const { history, undo, isolateHistory } = require('@codemirror/commands')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tsc-verify')
fs.mkdirSync(OUT, { recursive: true })
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'file-sync-bugfix-'))

let failed = 0
function check(name, ok, extra) {
  if (ok) console.log(`  ok   ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`)
  }
}

const ok = (data) => Promise.resolve({ ok: true, data })

/* ------------------------------ store 打包 ------------------------------ */

const STORE_STUBS = {
  '@/lib/ipc': `
    export async function call(promise) {
      try {
        const res = await promise
        return res && res.ok ? res.data : null
      } catch { return null }
    }
  `,
  './firmwareStore': `
    const state = { uploadTaskId: null, uploadedPath: null, markUploaded() {} }
    export const useFirmwareStore = { getState: () => state }
  `,
  '@/lib/taskNotify': `export function queueTransferNotify() {}
export function notifyTask() {}`,
  './sessionStore': `
    export const useSessionStore = { getState: () => ({ sessions: [] }) }
    export function pickSshSession() { return null }
  `
}

function storeStubPlugin() {
  return {
    name: 'store-stubs',
    setup(build) {
      for (const specifier of Object.keys(STORE_STUBS)) {
        const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
          path: specifier,
          namespace: 'store-stub'
        }))
      }
      build.onLoad({ filter: /.*/, namespace: 'store-stub' }, (args) => ({
        contents: STORE_STUBS[args.path],
        loader: 'js'
      }))
    }
  }
}

async function buildStore() {
  const outfile = path.join(OUT, 'file-sync-store.cjs')
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/renderer/src/stores/sftpStore.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile,
    logLevel: 'error',
    tsconfig: path.join(ROOT, 'tsconfig.web.json'),
    plugins: [storeStubPlugin()]
  })
  return require(outfile)
}

/* ----------------------------- manager 打包 ----------------------------- */

async function buildManager() {
  const stub = path.join(OUT, 'file-sync-session-stub.cjs')
  fs.writeFileSync(
    stub,
    `exports.sessionManager = {
      waitUntilReady: async () => {},
      list: () => [],
      statusOf: () => 'connected',
      isReconnecting: () => false
    }`
  )
  const electronStub = path.join(OUT, 'file-sync-electron-stub.cjs')
  fs.writeFileSync(
    electronStub,
    `module.exports = { app: { getPath: () => ${JSON.stringify(TMP)} } }` + String.fromCharCode(10)
  )
  const outfile = path.join(OUT, 'file-sync-manager.cjs')
  await esbuild.build({
    stdin: {
      contents: `export { SftpManager } from './src/main/ssh/sftpManager'`,
      resolveDir: ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    external: ['ssh2'],
    logLevel: 'error',
    alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [
      {
        name: 'stub-session-manager',
        setup(build) {
          build.onResolve({ filter: /sessionManager$/ }, (args) =>
            args.importer.endsWith('sftpManager.ts') ? { path: stub } : null
          )
        }
      },
      {
        name: 'stub-electron',
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }))
        }
      }
    ]
  })
  return require(outfile).SftpManager
}

/* ------------------------------ store 用例 ------------------------------ */

const readResolvers = new Map()
const localResolvers = new Map()
let writeCount = 0

async function waitResolver(map, key) {
  for (let i = 0; i < 200; i++) {
    if (map.has(key)) return map.get(key)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error(`等待 IPC 解析器超时：${key}`)
}

function installWindow() {
  global.window = {
    api: {
      sftp: {
        stat: (sessionId, filePath) =>
          ok(filePath === '/big' ? { size: 10, mtime: 2 } : { size: 8, mtime: 1 }),
        beginReadText: (sessionId, filePath) =>
          new Promise((resolve) => readResolvers.set(filePath, resolve)),
        writeText: () => {
          writeCount += 1
          return ok(true)
        },
        cancelReadText: () => ok(true),
        list: () => ok([])
      },
      local: {
        list: (dir) => new Promise((resolve) => localResolvers.set(dir, resolve))
      }
    }
  }
}

function resetStore(useSftpStore) {
  installWindow()
  readResolvers.clear()
  localResolvers.clear()
  writeCount = 0
  useSftpStore.setState({
    sessionId: 's1',
    localDir: '',
    localFiles: [],
    localLoading: false,
    localSel: [],
    navLocalSeq: 0,
    remoteDir: '',
    remoteFiles: [],
    remoteLoading: false,
    editing: null,
    editorTabs: [],
    editorTabActive: false,
    editorDirty: false,
    pendingEditorOpen: null,
    openingEditor: null,
    openEditorSeq: 0
  })
}

async function caseLocalNavRace(useSftpStore) {
  resetStore(useSftpStore)
  const pa = useSftpStore.getState().navLocal('A')
  const pb = useSftpStore.getState().navLocal('B')
  localResolvers.get('B')({ ok: true, data: [{ path: 'B' }] })
  await pb
  localResolvers.get('A')({ ok: true, data: [{ path: 'A' }] })
  await pa
  check('本地快速切目录只认最后一次（A 迟到不回跳 B）', useSftpStore.getState().localDir === 'B', useSftpStore.getState().localDir)
}

async function caseDirtyDuringOpen(useSftpStore) {
  resetStore(useSftpStore)
  // 先打开 A 并落定
  const openA = useSftpStore.getState().openEditor('s1', '/A')
  ;(await waitResolver(readResolvers, '/A'))({
    ok: true,
    data: { content: 'A', encoding: 'utf-8', size: 8, received: 8, done: true, streamId: null }
  })
  await openA
  check('前置：A 已打开', useSftpStore.getState().editing?.path === '/A')

  // 打开 B，读取在途时 A 变脏
  const openB = useSftpStore.getState().openEditor('s1', '/B')
  useSftpStore.getState().setEditorDirty(true)
  useSftpStore.getState().noteEditorEdit()
  ;(await waitResolver(readResolvers, '/B'))({
    ok: true,
    data: { content: 'B', encoding: 'utf-8', size: 8, received: 8, done: true, streamId: null }
  })
  await openB
  const st = useSftpStore.getState()
  check('读取途中编辑当前文档时，迟到结果不覆盖', st.editing?.path === '/A', st.editing?.path)
  check('改为挂起打开并请求确认', st.pendingEditorOpen?.path === '/B', st.pendingEditorOpen)
  check('脏标记保持', st.editorDirty === true, st.editorDirty)
}

async function caseStreamLoading(useSftpStore) {
  resetStore(useSftpStore)
  const open = useSftpStore.getState().openEditor('s1', '/big')
  ;(await waitResolver(readResolvers, '/big'))({
    ok: true,
    data: { content: 'head', encoding: 'utf-8', size: 10, received: 4, done: false, streamId: 'st1' }
  })
  await open
  const before = useSftpStore.getState().editing?.loading
  const blocked = await useSftpStore.getState().saveEditor('x')
  useSftpStore.getState().finishEditorStream('st1')
  const after = useSftpStore.getState().editing?.loading
  const saved = await useSftpStore.getState().saveEditor('head + rest')
  check('流式读取进行中 loading=true 且保存被拦', before === true && blocked === false, { before, blocked })
  check('finishEditorStream 后 loading=false', after === false, after)
  check('finishEditorStream 后可保存', saved === true && writeCount === 1, { saved, writeCount })
}

/* ----------------------------- manager 用例 ----------------------------- */

function makeShellClient(raw) {
  return {
    exec(command, callback) {
      const channel = new EventEmitter()
      channel.stderr = new EventEmitter()
      channel.end = () => {}
      callback(null, channel)
      setImmediate(() => {
        const body = command.includes('wc -c') ? Buffer.from(String(raw.length)) : raw
        channel.emit('data', body)
        channel.emit('close', 0)
      })
    }
  }
}

async function waitDone(manager) {
  return new Promise((resolve) => {
    manager.setProgressHandler((event) => {
      if (event.status === 'done' || event.status === 'error' || event.status === 'canceled') resolve(event)
    })
  })
}

async function caseEmptyDownload(SftpManager) {
  const localDir = fs.mkdtempSync(path.join(TMP, 'empty-'))
  const manager = new SftpManager()
  manager.resolveBackend = async () => 'sftp'
  manager.getSftp = async () => ({
    stat: (_name, cb) => cb(null, { isDirectory: () => true }),
    lstat: (_name, cb) => cb(null, { isDirectory: () => true, isSymbolicLink: () => false }),
    readdir: (_name, cb) => cb(null, [])
  })
  const done = waitDone(manager)
  manager.download('s1', ['/empty'], localDir)
  const event = await done
  const target = path.join(localDir, 'empty')
  check('空目录下载最终状态 done', event.status === 'done', event.status)
  check('空目录下载在本地建出目标目录', fs.existsSync(target), target)
}

async function caseShellGbkBegin(SftpManager) {
  const raw = Buffer.from('d6d0cec4', 'hex') // GBK「中文」，4 字节
  const manager = new SftpManager()
  manager.resolveBackend = async () => 'shell'
  manager.shellClient = async () => makeShellClient(raw)
  manager.stat = async () => ({ size: raw.length, mtime: 1, isDirectory: false })
  const read = await manager.beginReadText('s1', '/config')
  check('Shell 模式 GBK 内容解码正确', read.content === '中文', read.content)
  check('Shell 模式 size 取远端真实字节数', read.size === raw.length, { size: read.size, raw: raw.length })
}

async function caseShellGbkRange(SftpManager) {
  const raw = Buffer.from('d6d0cec4', 'hex')
  const manager = new SftpManager()
  manager.resolveBackend = async () => 'shell'
  manager.shellClient = async () => makeShellClient(raw)
  manager.stat = async () => ({ size: raw.length, mtime: 1, isDirectory: false })
  const range = await manager.readRange('s1', '/config', 0, raw.length)
  check('Shell 模式 GBK 大日志分段读取不乱码', range.content === '中文', range.content)
}

const noop = () => undefined
const ref = (current) => ({ current })

function extractDoSave() {
  const file = path.join(ROOT, 'src/renderer/src/components/files/RemoteEditor.tsx')
  const src = ts.createSourceFile(
    'RemoteEditor.tsx',
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  let node
  const walk = (n) => {
    if (node || !n) return
    if (ts.isVariableDeclaration(n) && n.name.getText(src) === 'doSave') {
      node = n.initializer
      return
    }
    ts.forEachChild(n, walk)
  }
  walk(src)
  return ts.transpileModule('(' + node.getText(src) + ')', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
}

function extractUpdateListener() {
  const file = path.join(ROOT, 'src/renderer/src/components/files/remoteEditor/useEditorView.ts')
  const src = ts.createSourceFile(
    'useEditorView.ts',
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  let node
  const walk = (n) => {
    if (node || !n) return
    if (ts.isVariableDeclaration(n) && n.name.getText(src) === 'updateListener') {
      node = n.initializer
      return
    }
    ts.forEachChild(n, walk)
  }
  walk(src)
  const fn = node.arguments[0]
  return ts.transpileModule('(' + fn.getText(src) + ')', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
}

/** 用真实 doSave / updateListener 源码搭一个最小编辑器，驱动脏标记与撤销 */
function buildEditorHarness(useSftpStore, initialText) {
  let state = EditorState.create({ doc: initialText, extensions: [history()] })
  const ctx = {
    revision: useSftpStore.getState().editing.rev,
    useSftpStore,
    loadingRef: ref(false),
    loadErrorRef: ref(false),
    savingRef: ref(false),
    setSaving: noop,
    setConfirmClose: noop,
    onCloseRef: ref(() => useSftpStore.getState().closeEditor()),
    onConfirmPendingOpen: useSftpStore.getState().confirmPendingEditorOpen,
    onDirtyChangeRef: ref(useSftpStore.getState().setEditorDirty),
    isolateHistory,
    savedDocRef: ref(state.doc),
    dirtyRef: ref(false),
    setDirty: noop,
    setJustSaved: noop,
    savedTimerRef: ref(null),
    clearTimeout,
    setTimeout: noop,
    useToastStore: { getState: () => ({ push: noop }) },
    tRef: ref(() => 'msg'),
    searchVersionRef: ref(0),
    findOpenRef: ref(false),
    scheduleSearchRef: ref(noop),
    remoteAppend: {},
    queueLineCount: noop,
    queueCursor: noop
  }
  const onUpdate = vm.runInNewContext(extractUpdateListener(), ctx)
  const applyTransaction = (tr) => {
    const startState = state
    state = tr.state
    onUpdate({
      transactions: [tr],
      docChanged: tr.docChanged,
      state,
      startState,
      selectionSet: false
    })
  }
  const view = {
    get state() {
      return state
    },
    dispatch(input) {
      applyTransaction(state.update(input))
    }
  }
  ctx.viewRef = ref(view)
  const save = vm.runInNewContext(extractDoSave(), ctx)
  const edit = (text) =>
    applyTransaction(
      state.update({
        changes: { from: state.doc.length, insert: text },
        annotations: isolateHistory.of('full')
      })
    )
  const doUndo = () => undo({ get state() { return state }, dispatch: applyTransaction })
  return { view, save, edit, undo: doUndo, ctx }
}

async function tickUntil(predicate) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('等待条件超时')
}

async function caseSaveDivergence(useSftpStore) {
  for (const closeAfter of [true, false]) {
    for (const diverge of [true, false]) {
      const { editor, disk, pauseNext } = await editorRaceFixture(useSftpStore)
      editor.edit(' first')
      const gate = pauseNext('writeText')
      const saving = editor.save(closeAfter)
      await gate.started
      if (diverge) editor.edit(' + later input')
      gate.finish()
      const result = await saving
      const label = `${closeAfter ? '保存并关闭' : '仅保存'} / ${diverge ? '保存期间继续输入' : '无新输入'}`
      const state = useSftpStore.getState()
      check(label, result === !diverge && state.editorDirty === diverge && (state.editing === null) === (closeAfter && !diverge) && disk['/A'] === 'a first')
    }
  }
}

async function caseReloadDuringTyping(useSftpStore) {
  resetStore(useSftpStore)
  global.window.api.sftp.beginReadText = () =>
    ok({ content: 'original', encoding: 'utf-8', size: 8, received: 8, done: true, streamId: null })
  await useSftpStore.getState().openEditor('s1', '/A')

  let resolveRead
  global.window.api.sftp.beginReadText = () => new Promise((resolve) => (resolveRead = resolve))
  useSftpStore.getState().reloadEditor()
  await tickUntil(() => resolveRead !== undefined)
  useSftpStore.getState().setEditorDirty(true)
  useSftpStore.getState().noteEditorEdit()
  resolveRead({ ok: true, data: { content: 'CHANGED', encoding: 'utf-8', size: 8, received: 8, done: true, streamId: null } })
  await tickUntil(() => useSftpStore.getState().pendingEditorOpen !== null)
  const st = useSftpStore.getState()
  check('重新载入途中输入不被旧内容覆盖', st.editing?.content === 'original', st.editing?.content)
  check('重新载入途中输入后改为挂起确认', st.pendingEditorOpen?.path === '/A' && st.editorDirty === true, st.pendingEditorOpen)
}

async function caseStreamIdCleared(useSftpStore) {
  resetStore(useSftpStore)
  global.window.api.sftp.beginReadText = () =>
    ok({ content: 'head', encoding: 'utf-8', size: 10, received: 4, done: false, streamId: 'st1' })
  global.window.api.sftp.writeText = () => ok(true)
  await useSftpStore.getState().openEditor('s1', '/big')
  useSftpStore.getState().finishEditorStream('st1')
  const after = useSftpStore.getState().editing
  check('流式收尾清空 streamId 且 loading=false', after?.streamId === null && after?.loading === false, { streamId: after?.streamId, loading: after?.loading })
  await useSftpStore.getState().saveEditor('head + rest')
  const saved = useSftpStore.getState().editing
  check('流式收尾后保存不再保留旧的流引用', saved?.streamId === null && saved?.loading === false, { streamId: saved?.streamId })
}

async function caseStaleClose(useSftpStore) {
  resetStore(useSftpStore)
  global.window.api.sftp.beginReadText = (id, file) =>
    ok({ content: file, encoding: 'utf-8', size: file.length, received: file.length, done: true, streamId: null, mtime: 100 })
  global.window.api.sftp.stat = () => ok({ size: 2, mtime: 100 })
  await useSftpStore.getState().openEditor('s1', '/A')
  const ed = buildEditorHarness(useSftpStore, '/A')

  let finishWrite
  let markStarted
  const writeStarted = new Promise((resolve) => (markStarted = resolve))
  global.window.api.sftp.writeText = () =>
    new Promise((resolve) => {
      finishWrite = () => resolve(ok(true))
      markStarted()
    })

  const saving = ed.save(true)
  await writeStarted
  await useSftpStore.getState().openEditor('s1', '/B')
  useSftpStore.getState().setEditorDirty(true)
  useSftpStore.getState().noteEditorEdit()
  finishWrite()
  const result = await saving
  const st = useSftpStore.getState()
  check('保存 A 的回包不会关闭正在编辑的 B', st.editing?.path === '/B' && st.editorDirty === true && result === false, {
    path: st.editing?.path,
    dirty: st.editorDirty,
    result
  })
}

async function caseConfirmReloadTyping(useSftpStore) {
  resetStore(useSftpStore)
  global.window.api.sftp.beginReadText = () =>
    ok({ content: 'orig', encoding: 'utf-8', size: 4, received: 4, done: true, streamId: null })
  await useSftpStore.getState().openEditor('s1', '/A')
  useSftpStore.getState().setEditorDirty(true)
  useSftpStore.getState().noteEditorEdit()

  useSftpStore.getState().reloadEditor()
  let resolveRead
  global.window.api.sftp.beginReadText = () => new Promise((resolve) => (resolveRead = resolve))
  const confirming = useSftpStore.getState().confirmPendingEditorOpen(useSftpStore.getState().pendingEditorOpen)
  await tickUntil(() => resolveRead !== undefined)
  useSftpStore.getState().setEditorDirty(true)
  useSftpStore.getState().noteEditorEdit()
  resolveRead({ ok: true, data: { content: 'NEW', encoding: 'utf-8', size: 3, received: 3, done: true, streamId: null } })
  await confirming
  const st = useSftpStore.getState()
  check('确认重新载入后新输入不被覆盖', st.editing?.content === 'orig', st.editing?.content)
  check('确认重新载入后新输入转为挂起确认', st.pendingEditorOpen?.path === '/A' && st.editorDirty === true, st.pendingEditorOpen)
}

async function caseUndoBaseline(useSftpStore) {
  resetStore(useSftpStore)
  global.window.api.sftp.beginReadText = () =>
    ok({ content: '/A', encoding: 'utf-8', size: 2, received: 2, done: true, streamId: null })
  global.window.api.sftp.stat = () => ok({ size: 2, mtime: 1 })
  await useSftpStore.getState().openEditor('s1', '/A')
  const ed = buildEditorHarness(useSftpStore, '/A')

  let finishWrite
  global.window.api.sftp.writeText = () =>
    new Promise((resolve) => {
      finishWrite = () => resolve(ok(true))
    })
  ed.edit('x')
  const saving = ed.save(false)
  await new Promise((resolve) => setImmediate(resolve))
  ed.edit('y')
  finishWrite()
  await saving
  ed.undo()
  const afterOne = useSftpStore.getState().editorDirty
  ed.undo()
  const afterTwo = useSftpStore.getState().editorDirty
  check('慢保存后撤销回快照视为已保存', afterOne === false, afterOne)
  check('继续撤销离开快照重新变脏', afterTwo === true, afterTwo)
}

async function caseConflictOverwrite(useSftpStore) {
  resetStore(useSftpStore)
  global.window.api.sftp.beginReadText = () =>
    ok({ content: 'base', encoding: 'utf-8', size: 4, received: 4, done: true, streamId: null, mtime: 1 })
  global.window.api.sftp.stat = () => ok({ size: 4, mtime: 2 })
  await useSftpStore.getState().openEditor('s1', '/A')
  useSftpStore.getState().setEditorDirty(true)

  let finishWrite
  global.window.api.sftp.writeText = () =>
    new Promise((resolve) => {
      finishWrite = () => resolve(ok(true))
    })
  await useSftpStore.getState().saveEditor('first')
  const overwriting = useSftpStore.getState().saveEditor('first', { overwrite: useSftpStore.getState().editorConflict })
  await new Promise((resolve) => setImmediate(resolve))
  useSftpStore.getState().noteEditorEdit()
  useSftpStore.getState().setEditorDirty(true)
  finishWrite()
  await overwriting
  check('冲突覆盖期间的新输入保持脏', useSftpStore.getState().editorDirty === true, useSftpStore.getState().editorDirty)

  await useSftpStore.getState().openEditor('s1', '/B')
  const st = useSftpStore.getState()
  check('覆盖后新输入在打开其他文件时触发确认', st.pendingEditorOpen?.path === '/B' && st.editing?.path === '/A', {
    pending: st.pendingEditorOpen,
    editing: st.editing?.path
  })
}

async function caseShellReadSizeUsesBytes(SftpManager) {
  const old = Buffer.from('old')
  let current = Buffer.from(old)
  const client = {
    exec(command, callback) {
      const channel = new EventEmitter()
      channel.stderr = new EventEmitter()
      channel.end = () => {}
      callback(null, channel)
      setImmediate(() => {
        if (command.startsWith('wc')) {
          channel.emit('data', Buffer.from(String(old.length)))
        } else {
          channel.emit('data', old)
          // 模拟读取之后远端文件被追加：此时若用新 stat 的大小配对旧正文就会漏报冲突
          current = Buffer.from('new remote data')
        }
        channel.emit('close', 0)
      })
    }
  }
  const manager = new SftpManager()
  manager.resolveBackend = async () => 'shell'
  manager.shellClient = async () => client
  manager.stat = async () => ({ size: current.length, mtime: 2, isDirectory: false })
  const read = await manager.beginReadText('s1', '/f')
  check('Shell 读取期间远端变化时 size 取实际读取字节', read.size === old.length && read.content === 'old', { size: read.size, content: read.content })
}

async function editorRaceFixture(store) {
  resetStore(store)
  const disk = { '/A': 'a', '/B': 'b', '/C': 'c' }
  const times = { '/A': 1, '/B': 1, '/C': 1 }
  const api = global.window.api.sftp = {
    beginReadText: (_session, file) => ok({ content: disk[file], size: disk[file].length, received: disk[file].length, mtime: times[file], encoding: 'utf-8', done: true, streamId: null }),
    stat: (_session, file) => ok({ size: disk[file].length, mtime: times[file] }),
    writeText: (_session, file, body) => {
      disk[file] = body
      times[file]++
      return ok(true)
    }
  }
  function pauseNext(method) {
    const original = api[method]
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    api[method] = async (...args) => {
      api[method] = original
      entered.resolve()
      await release.promise
      return original(...args)
    }
    return { started: entered.promise, finish: release.resolve }
  }
  const open = file => store.getState().openEditor('s1', file)
  await open('/A')
  return { disk, times, open, pauseNext, editor: buildEditorHarness(store, 'a') }
}

async function caseSaveOwnership(store) {
  for (const reopen of [true, false]) {
    const { editor, open, pauseNext } = await editorRaceFixture(store)
    const gate = pauseNext(reopen ? 'writeText' : 'stat')
    const saving = editor.save(true)
    await gate.started
    await open('/B')
    const file = reopen ? '/A' : '/B'
    if (reopen) await open(file)
    buildEditorHarness(store, 'draft', 's1', file).edit('!')
    gate.finish()
    await saving
    check(`旧回包保留 ${file} 新实例的草稿`, store.getState().editing?.path === file && store.getState().editorDirty)
  }
  const { editor, open, pauseNext } = await editorRaceFixture(store)
  editor.edit('1')
  await open('/B')
  const request = store.getState().pendingEditorOpen
  const gate = pauseNext('writeText')
  const saving = editor.save(false, request)
  await gate.started
  await store.getState().confirmPendingEditorOpen(request)
  buildEditorHarness(store, 'b', 's1', '/B').edit(' draft')
  await open('/C')
  gate.finish()
  await saving
  check('保存并打开只消费原确认请求', store.getState().editing?.path === '/B' && store.getState().pendingEditorOpen?.path === '/C' && store.getState().editorDirty)
}

async function casePendingReplacedWithoutSwitch(store) {
  const { editor, open, pauseNext, disk } = await editorRaceFixture(store)
  editor.edit('1')
  await open('/B')
  const gate = pauseNext('writeText')
  const saving = editor.save(false, store.getState().pendingEditorOpen)
  await gate.started
  await open('/C')
  gate.finish()
  await saving
  check('写入成功也不能消费同一文档的新切换请求', disk['/A'] === 'a1' && store.getState().editing?.path === '/A' && store.getState().pendingEditorOpen?.path === '/C')
}

async function caseReopenedWrites(store) {
  const { editor, disk, pauseNext, open } = await editorRaceFixture(store)
  editor.edit('1')
  const gate = pauseNext('writeText')
  const first = editor.save(false)
  await gate.started
  await open('/B')
  await store.getState().confirmPendingEditorOpen(store.getState().pendingEditorOpen)
  await open('/A')
  const secondEditor = buildEditorHarness(store, disk['/A'])
  secondEditor.edit('2')
  const second = secondEditor.save(false)
  await new Promise(resolve => setImmediate(resolve))
  gate.finish()
  await Promise.all([first, second])
  check('同一路径重开后的保存先等待旧写入，再重新核对远端版本', disk['/A'] === 'a1' && store.getState().editorDirty && !!store.getState().editorConflict)
}

async function caseOverwriteIntent(store) {
  for (const close of [false, true]) {
    const { editor, times, disk, open } = await editorRaceFixture(store)
    editor.edit('1')
    times['/A']++
    if (!close) await open('/B')
    const pending = store.getState().pendingEditorOpen ?? undefined
    await editor.save(close, pending)
    const stale = store.getState().editorConflict
    editor.edit('2')
    const rejected = await editor.save(close, pending, stale)
    check('旧覆盖按钮不能写入新草稿', !rejected && disk['/A'] === 'a')
    await editor.save(close, pending)
    const valid = store.getState().editorConflict
    const done = await editor.save(valid.close, valid.open, valid)
    await new Promise(resolve => setImmediate(resolve))
    check(close ? '确认覆盖后关闭原文档' : '确认覆盖后继续原打开请求', done && disk['/A'] === 'a12' && (close ? store.getState().editing === null : store.getState().editing?.path === '/B'))
  }
}

async function caseSaveSnapshots(store) {
  {
    const { editor, disk, pauseNext } = await editorRaceFixture(store)
    editor.edit('x')
    const gate = pauseNext('writeText')
    const saving = editor.save(false)
    await gate.started
    editor.edit('y')
    gate.finish()
    await saving
    const resaved = await editor.save(false)
    check('继续输入后再次保存不会和自己的写入冲突', resaved && disk['/A'] === 'axy' && !store.getState().editorDirty)
  }
  {
    const { editor, disk, pauseNext } = await editorRaceFixture(store)
    editor.edit('x')
    const gate = pauseNext('writeText')
    const saving = editor.save(false)
    await gate.started
    editor.undo()
    editor.edit('z')
    editor.edit('q')
    gate.finish()
    await saving
    editor.undo()
    check('同深度不同分支仍为未保存', disk['/A'] === 'ax' && editor.view.state.doc.toString() === 'az' && store.getState().editorDirty)
  }
  {
    const { editor, disk, times, pauseNext } = await editorRaceFixture(store)
    editor.edit('1')
    times['/A']++
    disk['/A'] = 'external'
    const gate = pauseNext('stat')
    const saving = editor.save(false)
    await gate.started
    editor.edit('2')
    gate.finish()
    await saving
    check('冲突预检返回时已编辑，旧快照失效', !store.getState().editorConflict && store.getState().editorDirty && disk['/A'] === 'external')
  }
}

async function caseCancelBeforeMkdir(SftpManager) {
  const localDir = fs.mkdtempSync(path.join(TMP, 'cancel-'))
  let signalReady
  let resumeList
  const listing = new Promise((resolve) => (signalReady = resolve))
  const manager = new SftpManager()
  manager.resolveBackend = async () => 'sftp'
  manager.getSftp = async () => ({
    stat: (_p, cb) => cb(null, { isDirectory: () => true }),
    readdir: (_p, cb) => {
      resumeList = () => cb(null, [])
      signalReady()
    }
  })
  const done = waitDone(manager)
  const [id] = manager.download('s1', ['/empty'], localDir)
  await listing
  manager.cancelTransfer(id)
  resumeList()
  await done
  for (let i = 0; i < 400 && manager.hasActiveTransfers(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  await new Promise((resolve) => setTimeout(resolve, 5))
  const target = path.join(localDir, 'empty')
  check('列目录期间取消后不创建本地目录', !fs.existsSync(target), target)
}

async function caseShellSameLengthConflict(useSftpStore, SftpManager) {
  resetStore(useSftpStore)
  let disk = 'OLD'
  let mtime = 1
  const manager = new SftpManager()
  manager.resolveBackend = async () => 'shell'
  manager.stat = async () => ({ size: disk.length, mtime, isDirectory: false })
  manager.shellClient = async () => ({
    exec(command, callback) {
      const channel = new EventEmitter()
      channel.stderr = new EventEmitter()
      channel.end = () => {}
      callback(null, channel)
      setImmediate(() => {
        channel.emit('data', Buffer.from(command.startsWith('wc') ? String(disk.length) : disk))
        // 读取过程中远端被等长改写：长度不变、修改时间前进
        if (command.startsWith('cat')) {
          disk = 'NEW'
          mtime = 2
        }
        channel.emit('close', 0)
      })
    }
  })
  global.window.api.sftp = {
    beginReadText: async () => ok(await manager.beginReadText('s1', '/A')),
    stat: async () => ok(await manager.stat()),
    writeText: async (_id, _path, text) => {
      disk = text
      return ok(true)
    }
  }
  await useSftpStore.getState().openEditor('s1', '/A')
  const editing = useSftpStore.getState().editing
  const saved = await useSftpStore.getState().saveEditor('OLD!')
  const conflict = useSftpStore.getState().editorConflict
  check('Shell 等长改写触发冲突而非静默覆盖', editing.mtime === 1 && saved === false && !!conflict && disk === 'NEW', {
    recordedMtime: editing.mtime,
    saved,
    conflict: !!conflict,
    disk
  })
}

/* ------------------------------ 静态断言 ------------------------------ */

function staticChecks() {
  const editorDir = path.join(ROOT, 'src/renderer/src/components/files/remoteEditor')
  const editor = [
    fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/files/RemoteEditor.tsx'), 'utf8'),
    ...(fs.existsSync(editorDir)
      ? fs
          .readdirSync(editorDir)
          .sort()
          .filter((name) => /\.(ts|tsx)$/.test(name))
          .map((name) => fs.readFileSync(path.join(editorDir, name), 'utf8'))
      : [])
  ].join('\n')
  const finishCalls = (editor.match(/finishEditorStream\(streamId(?:\s*,\s*(?:true|false))?\)/g) || []).length
  check('流式读取收尾（完成 / 失败）都同步 store.loading', finishCalls >= 2, finishCalls)
}

/* -------------------------------- 入口 -------------------------------- */

async function main() {
  installWindow()
  const { useSftpStore } = await buildStore()
  const SftpManager = await buildManager()

  console.log('[store] 本地导航 / 编辑器')
  await caseLocalNavRace(useSftpStore)
  await caseDirtyDuringOpen(useSftpStore)
  await caseStreamLoading(useSftpStore)
  await caseSaveDivergence(useSftpStore)
  await caseReloadDuringTyping(useSftpStore)
  await caseStreamIdCleared(useSftpStore)
  await caseStaleClose(useSftpStore)
  await caseConfirmReloadTyping(useSftpStore)
  await caseUndoBaseline(useSftpStore)
  await caseConflictOverwrite(useSftpStore)
  await caseSaveOwnership(useSftpStore)
  await casePendingReplacedWithoutSwitch(useSftpStore)
  await caseReopenedWrites(useSftpStore)
  await caseOverwriteIntent(useSftpStore)
  await caseSaveSnapshots(useSftpStore)

  console.log('[manager] 空目录 / Shell 编码')
  await caseEmptyDownload(SftpManager)
  await caseShellGbkBegin(SftpManager)
  await caseShellGbkRange(SftpManager)
  await caseShellReadSizeUsesBytes(SftpManager)
  await caseCancelBeforeMkdir(SftpManager)
  await caseShellSameLengthConflict(useSftpStore, SftpManager)

  console.log('[静态] 编辑器收尾接线')
  staticChecks()

  fs.rmSync(TMP, { recursive: true, force: true })
  console.log(`\n${failed === 0 ? '文件同步缺陷回归全部通过' : `${failed} 项失败`}`)
  process.exit(failed === 0 ? 0 : 1)
}

setTimeout(() => { throw new Error('文件同步回归未在 30 秒内完成') }, 30_000)
main().catch((err) => {
  console.error(err)
  process.exit(2)
})
