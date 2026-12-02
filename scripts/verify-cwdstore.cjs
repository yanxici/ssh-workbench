/**
 * cwdStore 行为单测：seq 语义（这是「侧栏跟随」的核心契约）。
 *
 * 用 esbuild 把真实的 src/renderer/src/stores/cwdStore.ts 打成 CJS，只 stub 掉
 * 两个副作用（IPC 与 home 缓存），store 本身的逻辑是线上那份。
 *
 * 用法：node scripts/verify-cwdstore.cjs
 */
const path = require('path')
const esbuild = require('esbuild')

/** 依赖替身：store 只在「缺 home 时补一次」才会用到它们 */
const STUBS = {
  'lib-ipc': `
    export const call = (p) => (p && p.then ? p : Promise.resolve(null))
    export function ipcStub() {}
  `,
  'lib-remote-home': `
    const homes = new Map()
    export function cachedHome(id) { return homes.get(id) || '' }
    export function rememberHome(id, h) { homes.set(id, h) }
    export function forgetHome(id) { homes.delete(id) }
  `,
  'lib-upload-dir': `
    export function normalizeRemoteDir(p) {
      if (typeof p !== 'string' || !p) return ''
      const out = []
      for (const seg of p.split('/')) {
        if (!seg || seg === '.') continue
        if (seg === '..') { out.pop(); continue }
        out.push(seg)
      }
      return '/' + out.join('/')
    }
  `
}

const plugin = {
  name: 'stubs',
  setup(build) {
    build.onResolve({ filter: /^@\/lib\/ipc$/ }, () => ({ path: 'lib-ipc', namespace: 'stub' }))
    build.onResolve({ filter: /^@\/lib\/remoteHome$/ }, () => ({
      path: 'lib-remote-home',
      namespace: 'stub'
    }))
    build.onResolve({ filter: /^@\/lib\/uploadDir$/ }, () => ({
      path: 'lib-upload-dir',
      namespace: 'stub'
    }))
    build.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
      contents: STUBS[a.path],
      loader: 'js'
    }))
  }
}

const SRC = path.join(__dirname, '../src/renderer/src/stores/cwdStore.ts')

async function main() {
  const out = await esbuild.build({
    entryPoints: [SRC],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    write: false,
    logLevel: 'silent',
    tsconfig: path.join(__dirname, '../tsconfig.web.json'),
    plugins: [plugin]
  })

  // zustand 在 node 里能直接跑；window 只在 call() 内部被摸到，用桩兜住
  const homeResolvers = []
  globalThis.window = {
    api: {
      sftp: {
        home: (id) =>
          new Promise((resolve) => {
            homeResolvers.push({ id, resolve })
          })
      }
    }
  }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', 'window', out.outputFiles[0].text)(
    mod,
    mod.exports,
    require,
    globalThis.window
  )
  await run(mod.exports, homeResolvers)
}

async function run(exports, homeResolvers) {
const {
  useCwdStore,
  seedCwdFromHome,
  applyOsc7,
  applyOscTitle,
  feedTerminalInput,
  resetSessionCwd
} = exports
let pass = 0
const fails = []
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass++
  else fails.push(`${label}\n    期望 ${e}\n    实际 ${a}`)
}
const st = () => useCwdStore.getState()
const seqOf = (id) => st().seq[id] ?? 0
const pathOf = (id) => st().path[id] ?? ''

/* 1. seed 只落基准，不产生事件 */
seedCwdFromHome('s1', '/home/dev')
eq(pathOf('s1'), '/home/dev', 'S1 seed 落基准')
eq(seqOf('s1'), 0, 'S2 seed 不递增 seq（不该触发跟随）')
seedCwdFromHome('s1', '/srv') // 已有值不覆盖
eq(pathOf('s1'), '/home/dev', 'S3 seed 不覆盖已有值')

/* 2. setPath 每次都产生事件，哪怕路径没变 —— 这就是「再 cd 一次要跳回去」 */
st().setPath('s1', '/opt')
eq(pathOf('s1'), '/opt', 'S4 setPath 更新路径')
eq(seqOf('s1'), 1, 'S5 setPath 递增 seq')
st().setPath('s1', '/opt')
eq(seqOf('s1'), 2, 'S6 同一路径再 cd 也递增 seq')

/* 3. 路径归一化后再存（尾斜杠 / 重复斜杠 / ..） */
st().setPath('s1', '/var//log/../log/')
eq(pathOf('s1'), '/var/log', 'S7 路径归一化')

/* 4. 空/非法输入不产生事件 */
st().setPath('s1', '')
eq(seqOf('s1'), 3, 'S8 空路径不递增 seq')
st().setPath('s1', null)
eq(seqOf('s1'), 3, 'S9 null 路径不递增 seq')

/* 5. 会话之间互不干扰 */
st().setPath('s2', '/tmp')
eq(pathOf('s1'), '/var/log', 'S10 其它会话不影响本会话路径')
eq(seqOf('s2'), 1, 'S11 其它会话独立计数')

/* 6. OSC 7 覆盖 */
applyOsc7('s1', 'file://host/home/dev/work')
eq(pathOf('s1'), '/home/dev/work', 'S12 OSC7 覆盖本地解析')
eq(seqOf('s1'), 4, 'S13 OSC7 也算一次事件')
applyOsc7('s1', 'not-a-url')
eq(seqOf('s1'), 4, 'S14 非法 OSC7 不产生事件')

/* 7. forget 清干净 */
st().forget('s1')
eq(pathOf('s1'), '', 'S15 forget 清路径')
eq(seqOf('s1'), 0, 'S16 forget 清 seq')
eq(pathOf('s2'), '/tmp', 'S17 forget 不影响其它会话')

/* 8. 订阅方按 seq 判断：模拟 FileExplorer 的跟随循环 */
let followed = 0
const jumps = []
const unsub = useCwdStore.subscribe((s) => {
  const seq = s.seq.s3 ?? 0
  if (seq <= followed) return
  followed = seq
  jumps.push(s.path.s3)
})
st().setPath('s3', '/a')
st().setPath('s3', '/a') // 用户手动逛走后再 cd 回同一路径 —— 必须再跳一次
st().setPath('s3', '/b')
unsub()
st().setPath('s3', '/c')
eq(jumps, ['/a', '/a', '/b'], 'S18 每次 cd 都触发一次跟随（含重复路径）')
eq(followed, 3, 'S19 退订后不再跟随')

/* 9. Tab 补全 + 方向键历史：经由 xterm 缓冲区行兜底（复现 Ubuntu cd dataEMB/ 失效现场） */
seedCwdFromHome('s4', '/home/yjy')
feedTerminalInput('s4', 'cd data\t')
feedTerminalInput('s4', '\r', 'yjy@yjy:~$ cd dataEMB/')
await Promise.resolve()
eq(pathOf('s4'), '/home/yjy/dataEMB', 'S20 Tab 补全 cd dataEMB/ 仍能更新 cwd')
eq(seqOf('s4'), 1, 'S21 Tab 补全 cd 递增 seq 触发跟随')

// 方向键翻历史
feedTerminalInput('s4', '\x1b[A')
feedTerminalInput('s4', '\r', 'yjy@yjy:~/dataEMB$ cd log/')
await Promise.resolve()
eq(pathOf('s4'), '/home/yjy/dataEMB/log', 'S22 方向键历史 cd log/ 基于当前目录解析')
eq(seqOf('s4'), 2, 'S23 方向键历史 cd 递增 seq')

/* 10. OSC 0/2 标题与被动上报去重：变了才跳，不变（如执行 ls）绝不把侧栏拽走 */
eq(typeof applyOscTitle, 'function', 'S24 导出 applyOscTitle')
if (typeof applyOscTitle === 'function') {
  const seqBefore = seqOf('s4')
  applyOscTitle('s4', 'yjy@yjy: /home/yjy/dataEMB/log')
  await Promise.resolve()
  eq(seqOf('s4'), seqBefore, 'S25 同目录重复 OSC 0 标题不递增 seq（执行 ls 不拽走侧栏）')

  applyOscTitle('s4', 'yjy@yjy: /var/log')
  await Promise.resolve()
  eq(pathOf('s4'), '/var/log', 'S26 OSC 0 标题变化时更新路径（覆盖 cd - / pushd / 脚本）')
  eq(seqOf('s4'), seqBefore + 1, 'S27 OSC 0 路径变化递增 seq')

  // OSC 7 同样：同目录重复上报不应递增 seq
  applyOsc7('s4', 'file://host/var/log')
  eq(seqOf('s4'), seqBefore + 1, 'S28 同目录重复 OSC 7 不递增 seq')

  // 缺 home 缓存时收到 ~ 标题：异步拉 home，且被更新的并发事件抢占时旧回调不回写
  applyOscTitle('s5', 'yjy@yjy: ~')
  applyOscTitle('s5', 'yjy@yjy: ~/dataEMB')
  eq(homeResolvers.length, 2, 'S29 缺 home 时发起 sftp.home 查询')
  // 故意让后发的先回来、先发的后回来，验证代际守卫
  homeResolvers[1].resolve('/home/yjy')
  await Promise.resolve()
  await Promise.resolve()
  homeResolvers[0].resolve('/home/yjy')
  await Promise.resolve()
  await Promise.resolve()
  eq(pathOf('s5'), '/home/yjy/dataEMB', 'S30 乱序 home 回调不会用旧标题覆盖新目录')
}

/* 11. 重连复用同一 sessionId：清旧目录但保留单调 seq，防 FileExplorer 吞掉重连后首次 cd */
eq(typeof resetSessionCwd, 'function', 'S31 导出 resetSessionCwd')
if (typeof resetSessionCwd === 'function') {
  st().setPath('s6', '/opt/old')
  st().setPath('s6', '/opt/older')
  const seqBeforeReset = seqOf('s6')
  resetSessionCwd('s6')
  eq(pathOf('s6'), '', 'S32 重连清空过期路径')
  eq(seqOf('s6'), seqBeforeReset, 'S33 重连保持 seq 单调不归零')
  seedCwdFromHome('s6', '/home/yjy')
  feedTerminalInput('s6', 'cd work\r')
  await Promise.resolve()
  eq(pathOf('s6'), '/home/yjy/work', 'S34 重连后相对 cd 基于新 home 解析')
  eq(seqOf('s6'), seqBeforeReset + 1, 'S35 重连后首次 cd 仍大于旧游标')
}

if (fails.length) {
  console.error(`\n✗ ${fails.length} 项失败，${pass} 项通过\n`)
  for (const f of fails) console.error('  - ' + f)
  process.exit(1)
}
console.log(`✓ cwdStore 全部 ${pass} 项通过`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
