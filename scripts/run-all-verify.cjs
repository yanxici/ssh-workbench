/**
 * 一次性跑完 scripts/ 下所有 verify-*.cjs，并给出汇总。
 *
 * 用法：
 *   node scripts/run-all-verify.cjs                  # 跑全部（默认四阶段安全并发）
 *   node scripts/run-all-verify.cjs --serial         # 强制严格单线程串行（排障用）
 *   node scripts/run-all-verify.cjs --jobs=6         # 调整纯 Node 并发数
 *   node scripts/run-all-verify.cjs --electron-jobs=1 # 调整 Electron/CDP 并发数（默认 1）
 *   node scripts/run-all-verify.cjs --only=ipc       # 只跑文件名含 ipc 的
 *   node scripts/run-all-verify.cjs --list           # 只列清单
 *
 * 设计要点：
 *   1. 每个脚本独立子进程，互不污染环境（多个脚本会自己起 ssh2 server / 临时 userData）。
 *   2. 安全并发分四阶段（隔离 CPU 峰值，避免 Node/esbuild 抢占导致 CDP 时序抖动）：
 *      - 阶段 1：先并行跑完只读 `.tsc-verify` 的 `NEEDS_TSC` 脚本；
 *      - 阶段 2：纯 Node 单测池（默认 6 并发）与共用 `.tsc-verify/electron-stub.cjs` 的
 *        6 个脚本（1 并发独立通道）并行；
 *      - 阶段 3：Electron/CDP 脚本池（默认 1 并发，重型脚本按耗时降序优先排入）；
 *      - 阶段 4：会 `rmSync('.tsc-verify')`、触发 `electron-vite build`、或依赖全局
 *        剪贴板 / 系统通知 / 桌面焦点的脚本最后严格逐一串行。
 *   3. 历史失败脚本已全部修复并纳入门禁（KNOWN_FAIL 为空，仍保留 --include-known-fail 兼容旧调用）。
 *   4. 需要 Electron 的脚本自动用 node_modules/electron 的二进制跑（app 对象只在 Electron 里存在）；
 *      `NEEDS_TSC` 脚本依赖 `.tsc-verify`，这里自动补一步编译。
 *   5. 退出码：有任一条失败即 1，供 CI 直接使用。
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const SCRIPTS = path.join(ROOT, 'scripts')

/** 已知在改动前就失败的脚本（目前已全部修复并纳入门禁） */
const KNOWN_FAIL = new Set()

/**
 * 依赖真实交互式 Windows 桌面（user32 mouse_event 原生鼠标点击）的脚本。
 * 无头 CI（CI=true / GITHUB_ACTIONS=true）没有前台交互桌面，坐标校准必然失败；
 * 等价逻辑回归已由 CDP 脚本（verify-tabmenu-e2e.cjs 等）覆盖。
 * CI 环境默认跳过，传 --include-os-click 可强制纳入。
 */
const NEEDS_INTERACTIVE_DESKTOP = new Set(['verify-tabbar-os.cjs', 'verify-tabmenu-os.cjs'])

/**
 * 必须在 Electron 里跑的脚本（用到 app / BrowserWindow / ipcMain）。
 *
 * 只用 CDP 驱动、自己 spawn 应用的那些 e2e（xterm6 / theme-tw4 / design-tokens /
 * experimental-flags / panel-switch / conn-phase / webgl / highlight-e2e /
 * notify-e2e / split-e2e / trzsz-e2e）**不在此列**：它们不需要 electron 模块，
 * 只用全局 fetch + WebSocket 连 CDP，而本仓是 Electron 33（内置 Node 20），
 * 没有全局 WebSocket（Node 21+ 才有）——用 Electron 跑会直接
 * `ReferenceError: WebSocket is not defined`。交给裸 node（Node 24）跑。
 */
const NEEDS_ELECTRON = new Set([
  'verify-ipc-registration.cjs',
  // clipboard 模块只在 Electron 里存在，脚本内部会自己重开一次
  'verify-clipboard.cjs',
  // 快捷键冲突的作用域感知（阶段 4）
  'verify-shortcut-scope.cjs',
  // 本地专用（.gitignore 忽略，只在有公司设备环境时存在），但运行器是按目录扫
  // 脚本的 —— 机器上有这个文件就会被收录。它 require('electron') 取 app.whenReady，
  // 用裸 node 跑会直接 `Cannot read properties of undefined (reading 'whenReady')`。
  'verify-xcmd-import.cjs'
])

/**
 * 虽然由裸 node 启动，但内部会 spawn Electron/CDP 实例的脚本。
 * 纳入阶段 3 的 Electron 并发池统一限流，避免拉起过多 Chromium 实例导致超时抖动。
 */
const SPAWNS_ELECTRON = new Set([
  'verify-conn-phase.cjs',
  'verify-design-tokens.cjs',
  'verify-experimental-flags.cjs',
  'verify-highlight-e2e.cjs',
  'verify-i18n-en.cjs',
  'verify-motion.cjs',
  'verify-panel-switch.cjs',
  'verify-resume-ui.cjs',
  'verify-split-e2e.cjs',
  'verify-tabmenu-e2e.cjs',
  'verify-taskbar-aumid.cjs',
  'verify-theme-tw4.cjs',
  'verify-trzsz-e2e.cjs',
  'verify-webgl.cjs',
  'verify-xterm6.cjs'
])

/**
 * 共用 `.tsc-verify/electron-stub.cjs` 的脚本：彼此不能并发写同一个 stub 文件，
 * 放进独立 1 并发通道即可（仍与其余无冲突纯 Node 脚本并行）。
 */
const SHARED_STUB_SERIAL = new Set([
  'verify-batch-exec.cjs',
  'verify-errors-reconnect.cjs',
  'verify-serial.cjs',
  'verify-session.cjs',
  'verify-sftp-resume-e2e.cjs',
  'verify-tunnel.cjs'
])

/**
 * 必须放在最后独占串行的脚本：
 * - verify-synonyms / verify-transfer-progress 会 rmSync 整个 `.tsc-verify` 目录；
 * - verify-icon-bundle 会触发 electron-vite build 改写 `out/`；
 * - verify-clipboard / verify-notify-e2e / OS 鼠标脚本依赖全局剪贴板或前台桌面状态。
 */
const EXCLUSIVE_SERIAL = new Set([
  'verify-synonyms.cjs',
  'verify-transfer-progress.cjs',
  'verify-icon-bundle.cjs',
  'verify-clipboard.cjs',
  'verify-notify-e2e.cjs',
  // ContextMenu 监听 window.blur 自动关闭，与其他 Electron 窗口并发启动时会因前台焦点被抢导致右键菜单意外关闭
  'verify-tabmenu-e2e.cjs',
  'verify-split-e2e.cjs',
  // 对面板切换耗时（<=100ms 空白 / <=700ms 内容）有严格毫秒阈值，避免与重型 Electron 测试并发争抢 CPU
  'verify-panel-switch.cjs',
  ...NEEDS_INTERACTIVE_DESKTOP
])

/** Electron 池内按典型耗时降序排在最前的重型脚本（LPT 调度，避免最慢任务落到尾部拉长总耗时） */
const ELECTRON_HEAVY_ORDER = [
  'verify-webgl.cjs',
  'verify-panel-switch.cjs',
  'verify-tabmenu-e2e.cjs',
  'verify-highlight-e2e.cjs',
  'verify-split-e2e.cjs',
  'verify-trzsz-e2e.cjs',
  'verify-xterm6.cjs',
  'verify-resume-ui.cjs',
  'verify-conn-phase.cjs',
  'verify-theme-tw4.cjs',
  'verify-experimental-flags.cjs',
  'verify-i18n-en.cjs',
  'verify-design-tokens.cjs',
  'verify-motion.cjs',
  'verify-taskbar-aumid.cjs'
]

/**
 * 需要先生成 .tsc-verify 编译产物。
 *
 * 旧名单只有 verify-zip，于是 --only=mdns 这类单跑会直接 MODULE_NOT_FOUND；
 * 名单要从「真的 require 了 .tsc-verify」的脚本里来，不能靠记忆维护。
 */
const NEEDS_TSC = new Set([
  'verify-native-core.cjs',
  'verify-zip.cjs',
  'verify-diff.cjs',
  'verify-mdns.cjs',
  'verify-metrics.cjs',
  'verify-net.cjs',
  'verify-parse.cjs',
  'verify-proxy.cjs',
  'verify-report.cjs',
  'verify-socks5.cjs'
])

const argv = process.argv.slice(2)
const onlyArg = argv.find((a) => a.startsWith('--only='))
const ONLY = onlyArg ? onlyArg.slice('--only='.length) : null
const LIST_ONLY = argv.includes('--list')
const SERIAL = argv.includes('--serial')
const INCLUDE_KNOWN = argv.includes('--include-known-fail')
const INCLUDE_OS_CLICK = argv.includes('--include-os-click')
const IS_CI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true'
const SKIP_OS_DESKTOP = IS_CI && !INCLUDE_OS_CLICK

function parsePositiveInt(flag, fallback) {
  const arg = argv.find((a) => a.startsWith(flag + '='))
  if (!arg) return fallback
  const n = Number(arg.slice(flag.length + 1))
  return Number.isInteger(n) && n >= 1 ? n : fallback
}

const cpuCount = Math.max(2, os.cpus().length)
const NODE_JOBS = SERIAL ? 1 : parsePositiveInt('--jobs', Math.min(6, Math.max(2, cpuCount - 1)))
// Windows 上多个 Electron 窗口同时运行会互相遮挡，触发 Chromium 遮挡节流暂停 rAF（影响 fit.fit() 与 xterm 装饰刷新）及抢焦点 blur
const ELECTRON_JOBS = SERIAL ? 1 : parsePositiveInt('--electron-jobs', 1)

const RUN_FIRST = [...NEEDS_TSC]

let files = fs
  .readdirSync(SCRIPTS)
  .filter((f) => /^verify-.*\.cjs$/.test(f))
  .sort()

files = [...files.filter((f) => RUN_FIRST.includes(f)), ...files.filter((f) => !RUN_FIRST.includes(f))]

if (ONLY) files = files.filter((f) => f.includes(ONLY))

const skippedKnown = files.filter((f) => !INCLUDE_KNOWN && KNOWN_FAIL.has(f))
const skippedDesktop = files.filter(
  (f) => SKIP_OS_DESKTOP && NEEDS_INTERACTIVE_DESKTOP.has(f) && !skippedKnown.includes(f)
)
const skippedSet = new Set([...skippedKnown, ...skippedDesktop])
const target = files.filter((f) => !skippedSet.has(f))

if (LIST_ONLY) {
  console.log('已知历史失败（默认跳过）：')
  for (const f of skippedKnown) console.log('  SKIP  ' + f)
  if (skippedDesktop.length) {
    console.log('\n无头 CI 环境跳过（依赖交互式桌面原生鼠标注入，CDP 用例仍执行）：')
    for (const f of skippedDesktop) console.log('  SKIP  ' + f + ' [os-desktop]')
  }
  console.log('\n待跑：')
  for (const f of target) {
    const tag = NEEDS_ELECTRON.has(f)
      ? ' [electron]'
      : NEEDS_TSC.has(f)
        ? ' [tsc]'
        : NEEDS_INTERACTIVE_DESKTOP.has(f)
          ? ' [os-desktop]'
          : EXCLUSIVE_SERIAL.has(f)
            ? ' [serial]'
            : ''
    console.log('  RUN   ' + f + tag)
  }
  console.log(`\n共 ${target.length} 个，跳过 ${skippedSet.size} 个`)
  process.exit(0)
}

/** 找 Electron 可执行文件（Linux/Windows 命名不同） */
function electronBin() {
  const base = path.join(ROOT, 'node_modules', 'electron', 'dist')
  const candidates =
    process.platform === 'win32'
      ? [path.join(base, 'electron.exe')]
      : process.platform === 'darwin'
        ? [path.join(base, 'Electron.app', 'Contents', 'MacOS', 'Electron')]
        : [path.join(base, 'electron')]
  return candidates.find((p) => fs.existsSync(p)) || null
}

function runTscOnce() {
  if (!target.some((f) => NEEDS_TSC.has(f))) return true
  console.log('\n[准备] 编译 tsconfig.verify.json（verify-zip 依赖 .tsc-verify）')
  const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  const r = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.verify.json'], {
    cwd: ROOT,
    stdio: 'inherit'
  })
  return r.status === 0
}

/**
 * native/bin 是 gitignored 的本机构建产物，干净 checkout 直接跑全量门禁会缺 .node。
 * 这里按需补一次编译；失败不提前退出，让 verify-native-core 用明确用例报红。
 */
function ensureNativeBuiltOnce() {
  if (!target.includes('verify-native-core.cjs')) return
  const bin = path.join(ROOT, 'native', 'bin', `portix-native.${process.platform}-${process.arch}.node`)
  if (fs.existsSync(bin)) return
  console.log('\n[准备] 缺少 native/bin 产物，执行 scripts/build-native.cjs')
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'build-native.cjs')], {
    cwd: ROOT,
    stdio: 'inherit'
  })
  if (r.status !== 0) {
    console.error('[准备] 原生核心编译失败（需要 Rust 工具链）；verify-native-core 将失败')
  }
}

/** 异步运行单个校验脚本，保持与旧串行模式完全一致的输出格式 */
function runScript(f, el) {
  const needsEl = NEEDS_ELECTRON.has(f)
  if (needsEl && !el) {
    console.log(`  SKIP  ${f}  （找不到 Electron 二进制）`)
    return Promise.resolve({ file: f, ok: false, skipped: true, ms: 0, out: '' })
  }

  return new Promise((resolve) => {
    const t0 = Date.now()
    // ELECTRON_RUN_AS_NODE 会让 electron 退化成纯 Node（app 变 undefined），必须显式清掉
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE

    const cmd = needsEl ? el : process.execPath
    const child = spawn(cmd, [path.join('scripts', f)], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      out += chunk.toString('utf8')
    })

    const finish = (ok) => {
      const ms = Date.now() - t0
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${f}  ${ms}ms`)
      if (!ok) {
        const text = out.trim().split('\n')
        const failLines = text.filter((l) => /\bFAIL\b/.test(l))
        for (const line of failLines.slice(0, 15)) console.log('        [!] ' + line.trim())
        for (const line of text.slice(-12)) console.log('        ' + line)
      }
      resolve({ file: f, ok, skipped: false, ms, out })
    }

    child.on('error', (err) => {
      out += '\n' + String(err)
      finish(false)
    })
    child.on('close', (code) => {
      finish(code === 0)
    })
  })
}

async function runPool(list, concurrency, el, results) {
  if (list.length === 0) return
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (nextIdx < list.length) {
      const f = list[nextIdx++]
      const res = await runScript(f, el)
      results.push(res)
    }
  })
  await Promise.all(workers)
}

async function main() {
  const suiteStart = Date.now()

  if (skippedKnown.length) {
    console.log(`跳过 ${skippedKnown.length} 个已知历史失败：${skippedKnown.join(', ')}`)
    console.log('（用 --include-known-fail 可纳入）\n')
  }
  if (skippedDesktop.length) {
    console.log(`跳过 ${skippedDesktop.length} 个无头 CI 不可用的桌面鼠标脚本：${skippedDesktop.join(', ')}`)
    console.log('（用 --include-os-click 可强制纳入；等价 CDP 用例 verify-tabmenu-e2e.cjs 仍执行）\n')
  }

  ensureNativeBuiltOnce()

  if (!runTscOnce()) {
    console.error('tsc 编译失败，verify-zip 无法运行')
    process.exit(1)
  }

  const el = electronBin()
  const results = []

  if (SERIAL) {
    console.log(`[调度] 串行模式（共 ${target.length} 个脚本）`)
    await runPool(target, 1, el, results)
  } else {
    const phase1Tsc = target.filter((f) => NEEDS_TSC.has(f))
    const phase4Exclusive = target.filter((f) => EXCLUSIVE_SERIAL.has(f) && !NEEDS_TSC.has(f))
    const middle = target.filter((f) => !NEEDS_TSC.has(f) && !EXCLUSIVE_SERIAL.has(f))

    const phase2SharedStub = middle.filter((f) => SHARED_STUB_SERIAL.has(f))
    const phase3Electron = middle
      .filter((f) => !SHARED_STUB_SERIAL.has(f) && (NEEDS_ELECTRON.has(f) || SPAWNS_ELECTRON.has(f)))
      .sort((a, b) => {
        const ia = ELECTRON_HEAVY_ORDER.indexOf(a)
        const ib = ELECTRON_HEAVY_ORDER.indexOf(b)
        const ra = ia === -1 ? 999 : ia
        const rb = ib === -1 ? 999 : ib
        return ra !== rb ? ra - rb : a.localeCompare(b)
      })
    const phase2Node = middle.filter(
      (f) => !SHARED_STUB_SERIAL.has(f) && !NEEDS_ELECTRON.has(f) && !SPAWNS_ELECTRON.has(f)
    )

    console.log(
      `[调度] 安全并发（Node=${NODE_JOBS}，Electron=${ELECTRON_JOBS}；阶段1(tsc)=${phase1Tsc.length}，阶段2(node)=${phase2Node.length}+${phase2SharedStub.length}，阶段3(electron)=${phase3Electron.length}，阶段4(独占)=${phase4Exclusive.length}）`
    )

    // 阶段 1：只读 `.tsc-verify` 的编译产物校验
    await runPool(phase1Tsc, NODE_JOBS, el, results)

    // 阶段 2：纯 Node 池 + 共享 stub 单通道（与 Electron 池分阶段，避免 esbuild/tsc 峰值拖慢 CDP 时序）
    await Promise.all([
      runPool(phase2Node, NODE_JOBS, el, results),
      runPool(phase2SharedStub, 1, el, results)
    ])

    // 阶段 3：Electron/CDP 池（默认 2 并发，LPT 降序启动）
    await runPool(phase3Electron, ELECTRON_JOBS, el, results)

    // 阶段 4：独占串行（删 .tsc-verify / 重建 out/ / 系统剪贴板 / 系统通知 / 桌面点击）
    await runPool(phase4Exclusive, 1, el, results)
  }

  const failed = results.filter((r) => !r.ok && !r.skipped)
  const passed = results.filter((r) => r.ok)
  const totalSec = ((Date.now() - suiteStart) / 1000).toFixed(1)

  console.log(
    `\n=== 汇总：${passed.length} 通过 / ${failed.length} 失败 / ${results.filter((r) => r.skipped).length} 跳过（总耗时 ${totalSec}s）===`
  )
  if (failed.length) {
    console.log('失败清单：')
    for (const f of failed) console.log('  - ' + f.file)
  }
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
