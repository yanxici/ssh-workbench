/**
 * IPC 契约门禁：通道覆盖、注册覆盖、标题覆盖、高危通道校验。
 *
 * 检查的是「三份清单是否同源」：
 *   src/shared/ipc.ts          常量（206 = 186 invoke + 20 event）
 *   src/shared/ipcContract.ts  每个通道的 args/result
 *   src/main/ipc/handle.ts     186 个中文错误标题
 *   src/main/ipc/*.ts          实际注册的 handle(IPC.X) / ipcMain.handle(IPC.X)
 *
 * 另外把 validators.ts 打包后真跑几组坏参数，确认高危守卫不是「只写了个名字」。
 *
 * 用法：node scripts/verify-ipc-contract.cjs
 */
const fs = require('fs')
const path = require('path')
const os = require('os')
const esbuild = require('esbuild')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

let pass = 0
let fail = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    fails.push(`${name}${detail ? ' -> ' + detail : ''}`)
  }
}

/* ---------- 1. ipc.ts 常量 ---------- */
const ipcSrc = read('src/shared/ipc.ts')
const constants = new Map()
for (const match of ipcSrc.matchAll(/^\s{2}([A-Z0-9_]+):\s*'([^']+)'/gm)) {
  constants.set(match[1], match[2])
}
const invokeValues = new Set(
  [...constants].filter(([key]) => !key.startsWith('EVT_')).map(([, value]) => value)
)
const eventValues = new Set(
  [...constants].filter(([key]) => key.startsWith('EVT_')).map(([, value]) => value)
)
check('ipc.ts 常量总数为 206', constants.size === 206, String(constants.size))
check('invoke 通道 186 个', invokeValues.size === 186, String(invokeValues.size))
check('event 通道 20 个', eventValues.size === 20, String(eventValues.size))

/* ---------- 2. ipcContract.ts / ipcContract/*.ts 覆盖 ---------- */
const contractDir = path.join(ROOT, 'src/shared/ipcContract')
const contractFiles = [
  path.join(ROOT, 'src/shared/ipcContract.ts'),
  ...(fs.existsSync(contractDir)
    ? fs
        .readdirSync(contractDir)
        .filter((name) => name.endsWith('.ts'))
        .sort()
        .map((name) => path.join(contractDir, name))
    : [])
]
const interfaceDecls = new Map()
for (const file of contractFiles) {
  const sourceFile = ts.createSourceFile(
    path.basename(file),
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  for (const stmt of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      interfaceDecls.set(stmt.name.text, { decl: stmt, sourceFile })
    }
  }
}
function collectInterfaceMembers(name, out = new Map(), visited = new Set()) {
  if (visited.has(name)) return out
  visited.add(name)
  const entry = interfaceDecls.get(name)
  if (!entry) return out
  const { decl, sourceFile } = entry
  if (decl.heritageClauses) {
    for (const clause of decl.heritageClauses) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
      for (const typeNode of clause.types) {
        if (ts.isIdentifier(typeNode.expression)) {
          collectInterfaceMembers(typeNode.expression.text, out, visited)
        }
      }
    }
  }
  for (const member of decl.members) {
    if (!ts.isPropertySignature(member)) continue
    if (
      ts.isStringLiteral(member.name) ||
      ts.isNoSubstitutionTemplateLiteral(member.name)
    ) {
      out.set(member.name.text, member.type ? member.type.getText(sourceFile) : '')
    }
  }
  return out
}
const invokeMembers = collectInterfaceMembers('IpcInvokeContract')
const eventMembers = collectInterfaceMembers('IpcEventContract')
const contractInvoke = new Set(invokeMembers.keys())
const contractEvent = new Set(eventMembers.keys())

check('IpcInvokeContract 恰好 186 条', contractInvoke.size === 186, String(contractInvoke.size))
check('IpcEventContract 恰好 20 条', contractEvent.size === 20, String(contractEvent.size))
const missingInvoke = [...invokeValues].filter((channel) => !contractInvoke.has(channel))
const extraInvoke = [...contractInvoke].filter((channel) => !invokeValues.has(channel))
check('每个 invoke 常量都有契约', missingInvoke.length === 0, missingInvoke.join(','))
check('契约没有多余 invoke 通道', extraInvoke.length === 0, extraInvoke.join(','))
const missingEvent = [...eventValues].filter((channel) => !contractEvent.has(channel))
const extraEvent = [...contractEvent].filter((channel) => !eventValues.has(channel))
check('每个 event 常量都有契约', missingEvent.length === 0, missingEvent.join(','))
check('契约没有多余 event 通道', extraEvent.length === 0, extraEvent.join(','))

/* ---------- 3. channelTitle 覆盖 ---------- */
const handleSrc = read('src/main/ipc/handle.ts')
const titleStart = handleSrc.indexOf('const CHANNEL_TITLES')
const titleBlock = handleSrc.slice(titleStart, handleSrc.indexOf('\n}', titleStart))
const titled = new Set([...titleBlock.matchAll(/^\s{2}'([^']+)':/gm)].map((m) => m[1]))
const missingTitle = [...invokeValues].filter((channel) => !titled.has(channel))
check(
  `channelTitle 覆盖全部 ${invokeValues.size} 个 invoke 通道`,
  missingTitle.length === 0,
  missingTitle.join(',')
)

/* ---------- 4. 实际注册覆盖 ---------- */
const ipcDir = path.join(ROOT, 'src/main/ipc')
const registered = new Map()
for (const name of fs.readdirSync(ipcDir)) {
  if (!name.endsWith('.ts') || name === 'handle.ts' || name === 'validators.ts') continue
  const src = fs.readFileSync(path.join(ipcDir, name), 'utf8')
  for (const match of src.matchAll(/(?:ipcMain\.)?handle\(\s*IPC\.([A-Z0-9_]+)/g)) {
    const channel = constants.get(match[1])
    if (channel) registered.set(channel, (registered.get(channel) ?? 0) + 1)
  }
}
const notRegistered = [...invokeValues].filter((channel) => !registered.has(channel))
const unknownRegistered = [...registered.keys()].filter((channel) => !invokeValues.has(channel))
check(
  `${invokeValues.size} 个 invoke 通道全部注册`,
  notRegistered.length === 0,
  notRegistered.join(',')
)
check('注册列表没有未知通道', unknownRegistered.length === 0, unknownRegistered.join(','))
const duplicated = [...registered].filter(([, count]) => count > 1)
check('没有通道被重复注册', duplicated.length === 0, JSON.stringify(duplicated))

/* ---------- 5. 高危通道校验覆盖 ---------- */
const validatorSrc = read('src/main/ipc/validators.ts')
const validated = new Set([...validatorSrc.matchAll(/^\s{2}'([^']+)':/gm)].map((m) => m[1]))

const HIGH_RISK_PREFIXES = ['sftp:', 'local:', 'zm:', 'trzsz:', 'batch:', 'diag:', 'fw:']
const HIGH_RISK_EXTRA = [
  'session:open',
  'session:openShell',
  'session:write',
  'session:resize',
  'session:broadcast',
  'session:setBaud',
  'session:break',
  'conn:import-apply',
  'conn:ext-import-apply',
  'conn:export',
  'settings:set',
  'transfer:record-upsert',
  'backup:create',
  'backup:restore',
  'update:install'
]

// 从契约体里判断该通道是否带参数（args: [] 视为无参）
const argsByChannel = new Map()
for (const [key, typeText] of invokeMembers) {
  const hasArgs = !/args:\s*\[\s*\]/.test(typeText)
  argsByChannel.set(key, hasArgs)
}

const highRisk = [...invokeValues].filter(
  (channel) =>
    HIGH_RISK_PREFIXES.some((prefix) => channel.startsWith(prefix)) ||
    HIGH_RISK_EXTRA.includes(channel)
)
const unguarded = highRisk.filter(
  (channel) => argsByChannel.get(channel) === true && !validated.has(channel)
)
check(
  '带参数的高危通道全部有入参守卫',
  unguarded.length === 0,
  unguarded.join(',')
)

/* ---------- 6. 守卫真的会拒绝坏参数 ---------- */
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-contract-'))
const bundle = path.join(OUT_DIR, 'validators.cjs')
esbuild.buildSync({
  entryPoints: [path.join(ROOT, 'src/main/ipc/validators.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared') }
})
const { validateIpcArgs } = require(bundle)

const bad = [
  ['session:open', [{ sessionId: '', connectionId: 'c', cols: 80, rows: 24 }]],
  ['session:open', [{ sessionId: 's', connectionId: 'c', cols: 0, rows: 24 }]],
  ['session:write', ['', 'x']],
  ['sftp:list', [42, '/tmp']],
  ['sftp:upload', ['s', 'not-an-array', '/tmp']],
  ['zm:confirm', ['req', 'yes']],
  ['zm:choose-dir', [123]],
  ['zm:abort', ['']],
  ['zm:state', [42]],
  ['batch:run', ['run', ['s'], 'uptime', 'oops']],
  ['diag:report-export', ['id', 'pdf']],
  ['conn:import-apply', ['/tmp/a.swconn', undefined, 'merge']],
  ['conn:import-apply', ['', undefined, 'skip']],
  ['diag:report-export', ['', 'md']],
  ['transfer:record-upsert', [{ id: 'x' }]],
  ['transfer:record-upsert', [{ id: 'x', direction: 'download', via: 'ftp' }]],
  ['conn:update-tags', [['id'], ['tag'], 'upsert']],
  ['highlight:export', ['not-an-array']]
]
for (const [channel, args] of bad) {
  check(`坏参数被拒：${channel} ${JSON.stringify(args)}`, validateIpcArgs(channel, args) !== null)
}

const good = [
  ['session:open', [{ sessionId: 's', connectionId: 'c', cols: 80, rows: 24 }]],
  ['session:write', ['s', 'x']],
  ['session:write', ['s', '']],
  ['sftp:list', ['s', '/tmp']],
  ['sftp:upload', ['s', ['C:/a'], '/tmp', { force: true }]],
  ['sftp:write', ['s1', '/etc/a.conf', '']],
  ['sftp:upload', ['s1', ['C:/a.txt'], '']],
  ['sftp:upload-dialog', ['s1', '']],
  ['zm:confirm', ['req', true, true]],
  ['zm:confirm', ['req', false]],
  ['zm:choose-dir', ['s1']],
  ['zm:abort', ['s1']],
  ['zm:state', ['s1']],
  ['batch:run', ['run', ['s'], 'uptime', 5000]],
  ['diag:report-export', ['id', 'md']],
  ['conn:import-apply', ['/tmp/a.swconn', undefined, 'skip']],
  ['conn:import-apply', ['/tmp/a.swconn', 'pwd', 'overwrite']],
  ['conn:ext-import-apply', ['ssh-config', ['/tmp/cfg'], 'overwrite']],
  ['transfer:record-upsert', [{ id: 'x', direction: 'download', via: 'zmodem' }]],
  ['conn:update-tags', [['id'], ['tag'], 'add']],
  ['highlight:export', [[]]]
]
for (const [channel, args] of good) {
  const problem = validateIpcArgs(channel, args)
  check(`好参数放行：${channel}`, problem === null, problem || '')
}

console.log('')
if (fails.length) {
  console.log('失败项：')
  for (const f of fails) console.log('  FAIL  ' + f)
  console.log('')
}
console.log(`结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
