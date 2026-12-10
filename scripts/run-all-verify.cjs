/**
 * 一次性跑完 scripts/ 下所有 verify-*.cjs，并给出汇总。
 *
 * 用法：
 *   node scripts/run-all-verify.cjs                  # 跑全量（四阶段安全并发，零跳过）
 *   node scripts/run-all-verify.cjs --changed        # 增量门禁：按 git diff 跑受影响脚本 + 核心守卫
 *   node scripts/run-all-verify.cjs --changed=HEAD~1 # 按指定基线跑增量门禁
 *   node scripts/run-all-verify.cjs --fast           # 只跑纯 Node/静态/单测（跳过 Electron/CDP，数秒完成）
 *   node scripts/run-all-verify.cjs --serial         # 强制严格单线程串行（排障用）
 *   node scripts/run-all-verify.cjs --jobs=12        # 调整纯 Node 并发数
 *   node scripts/run-all-verify.cjs --electron-jobs=3 # 调整 Electron/CDP 并发数
 *   node scripts/run-all-verify.cjs --only=ipc       # 只跑文件名含 ipc 的
 *   node scripts/run-all-verify.cjs --list           # 只列清单
 *
 * 性能设计：
 *   1. CDP 类脚本统一由裸 Node 启动（不再用外层 Electron 套壳启动内层 Electron）；
 *   2. Electron 脚本已通过 scripts/lib/cdp-ready.cjs 禁用 Windows 遮挡节流并改为条件轮询，
 *      阶段 3 默认 3 路并行（仅聚焦/全局剪贴板/耗时敏感脚本保留在阶段 4 独占串行）；
 *   3. 纯 Node 池默认最高 12 路并行，tsconfig.verify.json 开启增量缓存；
 *   4. 退出码：任一条失败即 1，供 CI 与发版门禁直接使用。
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const {
  ANTI_OCCLUSION_ARGS,
  waitCdpTarget,
  waitUntil,
  connectCdp,
  resetSharedUi
} = require('./lib/cdp-ready.cjs')

const ROOT = path.join(__dirname, '..')
const SCRIPTS = path.join(ROOT, 'scripts')

/** 已知在改动前就失败的脚本（目前已全部修复并纳入门禁） */
const KNOWN_FAIL = new Set()

/**
 * 依赖真实交互式 Windows 桌面（user32 mouse_event 原生鼠标点击）的脚本。
 * 无头 CI（CI=true / GITHUB_ACTIONS=true）没有前台交互桌面，坐标校准必然失败；
 * 等价逻辑回归已由 CDP 脚本（verify-tabmenu-e2e.cjs 等）覆盖。
 */
const NEEDS_INTERACTIVE_DESKTOP = new Set(['verify-tabbar-os.cjs', 'verify-tabmenu-os.cjs'])

/**
 * 必须由 Electron 二进制直接宿主执行的脚本（顶层 require('electron') 用到 app / BrowserWindow / ipcMain）。
 * 其余 CDP 驱动的 E2E 脚本都只需要 Node 24 的全局 fetch + WebSocket，不在此列（避免套壳双启 Electron）。
 */
const NEEDS_ELECTRON = new Set([
  'verify-ipc-registration.cjs',
  'verify-clipboard.cjs',
  'verify-shortcut-scope.cjs',
  'verify-xcmd-import.cjs'
])

/**
 * 由裸 Node 启动，但内部会 spawn Electron/CDP 实例的脚本。
 * 纳入阶段 3 Electron 并发池限流，与纯 Node 池隔离避免 CPU 峰值干扰时序。
 */
const SPAWNS_ELECTRON = new Set([
  'verify-xterm6.cjs',
  'verify-theme-tw4.cjs',
  'verify-design-tokens.cjs',
  'verify-experimental-flags.cjs',
  'verify-conn-phase.cjs',
  'verify-webgl.cjs',
  'verify-panel-switch.cjs',
  'verify-highlight-e2e.cjs',
  'verify-notify-e2e.cjs',
  'verify-split-e2e.cjs',
  'verify-trzsz-e2e.cjs',
  'verify-i18n-en.cjs',
  'verify-motion.cjs',
  'verify-resume-ui.cjs',
  'verify-tabmenu-e2e.cjs',
  'verify-taskbar-aumid.cjs',
  'verify-editor-hscroll-e2e.cjs',
  'verify-sandbox.cjs'
])

/**
 * 共用 `.tsc-verify/electron-stub.cjs` 的脚本：放进独立 1 并发通道，避免互踩 stub。
 */
const SHARED_STUB_SERIAL = new Set([
  'verify-batch-exec.cjs',
  'verify-errors-reconnect.cjs',
  'verify-serial.cjs',
  'verify-session.cjs',
  'verify-sftp-resume.cjs',
  'verify-sftp-resume-e2e.cjs',
  'verify-tunnel.cjs'
])

/** 纯 Node 池内按典型耗时降序排在最前的重型脚本（LPT 调度，避免长尾拖慢整体） */
const NODE_HEAVY_ORDER = [
  'verify-native-core.cjs',
  'verify-cdsync.cjs',
  'verify-conn-transfer.cjs',
  'verify-local-fs-guard.cjs',
  'verify-p2-theme-zen.cjs',
  'verify-no-cycles.cjs',
  'verify-adaptive-flush.cjs',
  'verify-conn-tags-batch.cjs',
  'verify-jsonstore-race.cjs'
]

/**
 * 可共享同一个常驻 Electron CDP 实例顺序执行的 UI/设置类校验脚本：
 * - 单窗口独享 CPU，既消除 4 次 Electron 冷启开销，又避免多窗口争抢（GitHub 4 核 CI 反而更稳）；
 * - 按只读 → 设置 → panel-switch 顺序执行，每个脚本之间经 CDP resetSharedUi 轻量复位状态；
 * - 任一脚本单独运行（或 --only 只命中 1 个）时仍走各自独立自启，互不影响。
 */
const SHARED_UI_ELECTRON = [
  'verify-design-tokens.cjs',
  'verify-motion.cjs',
  'verify-theme-tw4.cjs',
  'verify-experimental-flags.cjs',
  'verify-panel-switch.cjs'
]
const SHARED_UI_SET = new Set(SHARED_UI_ELECTRON)

/**
 * 会 rmSync('.tsc-verify') 或重建 out/ 的脚本：独占阶段里必须排在最后，
 * 否则排它后面的 verify-native-core 会找不到 .tsc-verify 编译产物。
 */
const TSC_DESTROYING = new Set(['verify-synonyms.cjs', 'verify-transfer-progress.cjs'])

/**
 * 必须放在最后独占串行的脚本：
 * - 是吞吐/时序基准（verify-native-core 的 ZMODEM 20MB 是单线程纯 CPU 活，
 *   和别的脚本同跑测到的是「这一核分到多少 CPU 时间」，4 路并发下 11 MB/s 掉到 4.8，
 *   真吞吐阈值会被调度噪声顶红）；
 * - 会 rmSync('.tsc-verify') 或重建 out/；
 * - 依赖全局剪贴板 / 系统通知 / 前台窗口焦点（blur 自动关闭菜单）。
 */
const EXCLUSIVE_SERIAL = new Set([
  'verify-native-core.cjs',
  'verify-synonyms.cjs',
  'verify-transfer-progress.cjs',
  'verify-icon-bundle.cjs',
  'verify-clipboard.cjs',
  'verify-notify-e2e.cjs',
  'verify-tabmenu-e2e.cjs',
  'verify-split-e2e.cjs',
  'verify-sandbox.cjs',
  ...NEEDS_INTERACTIVE_DESKTOP
])

/**
 * 独占阶段的执行顺序：基准脚本最先（此时 .tsc-verify 与 out/ 都还完好），
 * 删编译产物的脚本垫底。
 */
function exclusiveOrder(a, b) {
  const rank = (f) => (f === 'verify-native-core.cjs' ? 0 : TSC_DESTROYING.has(f) ? 2 : 1)
  const ra = rank(a)
  const rb = rank(b)
  return ra !== rb ? ra - rb : a.localeCompare(b)
}

/** Electron 池内按典型耗时降序排在最前的重型脚本（LPT 调度） */
const ELECTRON_HEAVY_ORDER = [
  'verify-webgl.cjs',
  'verify-highlight-e2e.cjs',
  'verify-editor-hscroll-e2e.cjs',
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

/** 需要先生成 .tsc-verify 编译产物的脚本 */
const NEEDS_TSC = new Set([
  'verify-native-core.cjs'
])

/** --changed 模式下始终必跑的超快核心静态守卫（总耗时 < 1.5s） */
const CORE_FAST_GUARDS = [
  'verify-repo-line.cjs',
  'verify-file-size.cjs',
  'verify-diff-budget-tool.cjs',
  'verify-batch-a-ui.cjs',
  'verify-batch-b-ui.cjs',
  'verify-batch-c-ui.cjs',
  'verify-batch-runtime.cjs',
  'verify-cross-stack-compat.cjs',
  'verify-i18n.cjs',
  'verify-privacy.cjs',
  'verify-ipc-contract.cjs',
  'verify-sandbox.cjs'
]

const argv = process.argv.slice(2)
const onlyArg = argv.find((a) => a.startsWith('--only='))
const ONLY = onlyArg ? onlyArg.slice('--only='.length) : null
const changedArg = argv.find((a) => a === '--changed' || a.startsWith('--changed='))
const CHANGED_MODE = Boolean(changedArg)
const CHANGED_BASE = changedArg && changedArg.includes('=') ? changedArg.slice('--changed='.length) : null
const FAST_MODE = argv.includes('--fast') || argv.includes('--no-electron')
const WITH_BENCH = argv.includes('--with-bench')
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
// GitHub Actions windows-latest 为 4 核 VM：CI 下保守并发（Node<=4, Electron=1）保稳零抖动；
// 本地多核桌面用安全并发（Node<=6, Electron=2~3）兼顾速度与稳定。
const NODE_JOBS = SERIAL
  ? 1
  : parsePositiveInt('--jobs', IS_CI ? Math.min(4, cpuCount) : Math.min(6, Math.max(2, cpuCount - 1)))
const ELECTRON_JOBS = SERIAL
  ? 1
  : parsePositiveInt(
      '--electron-jobs',
      IS_CI ? 1 : Math.min(3, Math.max(2, Math.floor(cpuCount / 4)))
    )

const RUN_FIRST = [...NEEDS_TSC]

let files = fs
  .readdirSync(SCRIPTS)
  .filter((f) => /^verify-.*\.cjs$/.test(f))
  .sort()

files = [...files.filter((f) => RUN_FIRST.includes(f)), ...files.filter((f) => !RUN_FIRST.includes(f))]

/** 按 git diff 收集改动路径并映射到受影响的 verify-*.cjs 脚本 */
function selectChangedScripts(allFiles, baseRef) {
  const changed = new Set()
  const addLines = (stdout) => {
    for (const raw of String(stdout || '').split('\n')) {
      const line = raw.trim()
      if (!line) continue
      changed.add(line.replace(/\\/g, '/'))
    }
  }

  const statusRes = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' })
  for (const raw of String(statusRes.stdout || '').split('\n')) {
    if (!raw.trim()) continue
    const filePart = raw.slice(3).trim().split(' -> ').pop()
    if (filePart) changed.add(filePart.replace(/\\/g, '/'))
  }

  if (baseRef) {
    const diffRes = spawnSync('git', ['diff', '--name-only', `${baseRef}..HEAD`], {
      cwd: ROOT,
      encoding: 'utf8'
    })
    addLines(diffRes.stdout)
  } else if (changed.size === 0) {
    const lastRes = spawnSync('git', ['diff', '--name-only', 'HEAD~1..HEAD'], {
      cwd: ROOT,
      encoding: 'utf8'
    })
    addLines(lastRes.stdout)
  }

  const picked = new Set(CORE_FAST_GUARDS.filter((f) => allFiles.includes(f)))
  const matchBy = (re) => {
    for (const f of allFiles) {
      if (re.test(f)) picked.add(f)
    }
  }

  let runAll = false
  for (const p of changed) {
    if (/^scripts\/verify-.*\.cjs$/.test(p)) {
      const name = path.basename(p)
      if (allFiles.includes(name)) picked.add(name)
      continue
    }
    if (/^(package\.json|tsconfig.*\.json|scripts\/run-all-verify\.cjs)$/.test(p)) {
      runAll = true
      break
    }
    if (/^vitest\.config\.ts$/.test(p)) {
      runAll = true
      break
    }
    if (/src\/(main\/bootstrap\/window\.ts|preload\/)/.test(p)) matchBy(/sandbox/)
    if (/^(README(\.en)?\.md|CHANGELOG\.md)$/.test(p)) matchBy(/docs-sync|release-notes/)
    if (/src\/(shared\/ipc|preload\/|main\/ipc\/)/.test(p)) matchBy(/ipc|contract/)
    if (/Connection|connectionStore|conn|externalImport/i.test(p)) matchBy(/conn|group-order|external-import|legacy-algo/)
    if (/Command|commandStore|synonyms/i.test(p)) matchBy(/command|group-order|synonyms/)
    if (/RemoteEditor|editorSearch|editorCache/i.test(p)) matchBy(/remote-editor|editor-hscroll|native-core/)
    if (/stateMachines|RemoteEditor|sftpStore/i.test(p)) {
      matchBy(/sm-file-save|sm-stream-chunk|sm-session-lifecycle/)
    }
    if (/sftp|File|LocalPane|RemotePane|Upload|dirCache|dirLoader|shellFs|pathGuard/i.test(p)) {
      matchBy(
        /sftp|upload|files-refresh|dircache|dirloader|shellfs|local-fs|resume|transfer-progress|dialog-dirs|sm-stream-chunk/
      )
    }
    if (/sessionManager|\/session\//i.test(p)) {
      matchBy(/session|pty-resize-sync|sm-session-lifecycle/)
    }
    if (/Terminal|xterm|highlight|notify|split|paneTree|trzsz|zmodem|paste|ime|cwd/i.test(p)) {
      matchBy(/terminal|xterm|highlight|notify|split|pane-tree|trzsz|zmodem|paste|ime|cwd|cdsync|adaptive-flush|session|webgl/)
    }
    if (/serial/i.test(p)) matchBy(/serial/)
    if (/tftp|firmware/i.test(p)) matchBy(/tftp/)
    if (/tunnel|proxy|socks5|backup/i.test(p)) matchBy(/tunnel|proxy|socks5|backup/)
    if (/styles\/|theme|colorThemes|tokens|motion|Experimental|tailwind\.config/i.test(p)) {
      matchBy(/theme|design-tokens|motion|experimental-flags|p2-theme/)
    }
    if (/settings|jsonStore|repo\//i.test(p)) matchBy(/jsonstore|conn-group|repository-split|experimental-flags/)
    // 渲染层 store 的「静默失败 / 定时器 / 重染 / 上报节流」这类行为只在这个脚本里断言
    if (/renderer\/src\/(stores|lib)\//i.test(p)) matchBy(/p2-runtime/)
    if (/shortcut|overlayKeys|a11y/i.test(p)) matchBy(/shortcut|keyboard-a11y/)
    if (/TabBar|ContextMenu|MainWorkspace|panel/i.test(p)) matchBy(/tabmenu|panel-switch|layout/)
    if (/native\/|rust|src\/main\/native/i.test(p)) matchBy(/native-core/)
    if (/i18n\//i.test(p)) matchBy(/i18n/)
    if (/clip|clipboard/i.test(p)) matchBy(/clipboard/)
    if (/dialogDirs/i.test(p)) matchBy(/dialog-dirs/)
    if (/hostkey|knownHosts|privateKey/i.test(p)) matchBy(/hostkey|privatekey/)
    if (/updater/i.test(p)) matchBy(/updater-channel/)
    if (/supportBundle|ipc\/support|ErrorLogSection/i.test(p)) matchBy(/support-bundle/)
    if (/log|cast/i.test(p)) matchBy(/log-replay|session-log/)
    if (/mdns|metrics|net|parse|report|diff|zip/i.test(p)) matchBy(/mdns|metrics|net|parse|report|diff|zip/)
  }

  return {
    changedList: [...changed],
    selected: runAll ? allFiles : allFiles.filter((f) => picked.has(f)),
    runAll
  }
}

let changedSummary = null
if (CHANGED_MODE) {
  changedSummary = selectChangedScripts(files, CHANGED_BASE)
  files = changedSummary.selected
}
if (ONLY) {
  const parts = ONLY.split(',').map((s) => s.trim()).filter(Boolean)
  files = files.filter((f) => parts.some((p) => f.includes(p)))
}
if (FAST_MODE) {
  // verify-sandbox.cjs 支持 --static-only 静态校验，在 --fast 模式下保留并以纯静态方式执行
  files = files.filter(
    (f) =>
      f === 'verify-sandbox.cjs' ||
      (!NEEDS_ELECTRON.has(f) && !SPAWNS_ELECTRON.has(f) && !NEEDS_INTERACTIVE_DESKTOP.has(f))
  )
}

const VITEST_ROOT = fs.existsSync(ROOT) ? fs.realpathSync.native(ROOT) : ROOT
const VITEST_ENTRY = path.join(VITEST_ROOT, 'node_modules', 'vitest', 'vitest.mjs')
const SHOULD_RUN_VITEST =
  fs.existsSync(VITEST_ENTRY) &&
  fs.existsSync(path.join(ROOT, 'tests')) &&
  (!ONLY || ONLY.split(',').some((p) => 'vitest'.includes(p.trim()) || p.trim().includes('vitest')))

const skippedKnown = files.filter((f) => !INCLUDE_KNOWN && KNOWN_FAIL.has(f))
const skippedDesktop = files.filter(
  (f) => SKIP_OS_DESKTOP && NEEDS_INTERACTIVE_DESKTOP.has(f) && !skippedKnown.includes(f)
)
const skippedSet = new Set([...skippedKnown, ...skippedDesktop])
const target = files.filter((f) => !skippedSet.has(f))

if (LIST_ONLY) {
  if (changedSummary) {
    console.log(
      `增量模式命中 ${changedSummary.changedList.length} 个改动文件` +
        (changedSummary.runAll ? '（触及基础配置，已自动扩展为全量）' : '')
    )
  }
  if (skippedKnown.length) {
    console.log('已知历史失败（默认跳过）：')
    for (const f of skippedKnown) console.log('  SKIP  ' + f)
  }
  if (skippedDesktop.length) {
    console.log('\n无头 CI 环境跳过（依赖交互式桌面原生鼠标注入，CDP 用例仍执行）：')
    for (const f of skippedDesktop) console.log('  SKIP  ' + f + ' [os-desktop]')
  }
  console.log('\n待跑：')
  for (const f of target) {
    const tag =
      FAST_MODE && f === 'verify-sandbox.cjs'
        ? ' [static-only]'
        : NEEDS_ELECTRON.has(f)
      ? ' [electron-host]'
      : SPAWNS_ELECTRON.has(f)
        ? ' [electron-cdp]'
        : NEEDS_TSC.has(f)
          ? ' [tsc]'
          : NEEDS_INTERACTIVE_DESKTOP.has(f)
            ? ' [os-desktop]'
            : EXCLUSIVE_SERIAL.has(f)
              ? ' [serial]'
              : ''
    console.log('  RUN   ' + f + tag)
  }
  if (SHOULD_RUN_VITEST) {
    console.log('  RUN   vitest (tests/**/*.test.ts)' + (CHANGED_MODE ? ' [related]' : ''))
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
  console.log('\n[准备] 增量编译 tsconfig.verify.json（.tsc-verify）')
  const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  const r = spawnSync(
    process.execPath,
    [tsc, '-p', 'tsconfig.verify.json', '--incremental', '--tsBuildInfoFile', '.tsc-verify/verify.tsbuildinfo'],
    { cwd: ROOT, stdio: 'inherit' }
  )
  return r.status === 0
}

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

/** 异步运行单个校验脚本 */
function runScript(f, el, extraEnv = null) {
  const needsEl = NEEDS_ELECTRON.has(f)
  if (needsEl && !el) {
    console.log(`  SKIP  ${f}  （找不到 Electron 二进制）`)
    return Promise.resolve({ file: f, ok: false, skipped: true, ms: 0, out: '' })
  }

  return new Promise((resolve) => {
    const t0 = Date.now()
    const env = { ...process.env, ...(extraEnv || {}) }
    delete env.ELECTRON_RUN_AS_NODE
    if (!WITH_BENCH) env.PORTIX_VERIFY_NO_BENCH = '1'

    const cmd = needsEl ? el : process.execPath
    const scriptArgs = [path.join('scripts', f)]
    if (FAST_MODE && f === 'verify-sandbox.cjs') {
      scriptArgs.push('--static-only')
    }
    const child = spawn(cmd, scriptArgs, {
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

/** 运行 Vitest 单元测试阶段（--changed 时优先按改动文件走 --related） */
function runVitestSuite() {
  return new Promise((resolve) => {
    const t0 = Date.now()
    let relatedFiles = []
    if (CHANGED_MODE && changedSummary && !changedSummary.runAll && changedSummary.changedList.length > 0) {
      relatedFiles = changedSummary.changedList.filter(
        (p) => /\.(ts|tsx|js|cjs|mjs)$/.test(p) && fs.existsSync(path.join(ROOT, p))
      )
    }
    const args =
      relatedFiles.length > 0
        ? [VITEST_ENTRY, 'related', ...relatedFiles, '--run', '--passWithNoTests']
        : [VITEST_ENTRY, 'run', '--passWithNoTests']

    // Windows 下须同时用 realpathSync.native 规范化入口与 cwd，防止小写盘符触发双份 Vitest ESM 实例
    const child = spawn(process.execPath, args, {
      cwd: VITEST_ROOT,
      env: process.env,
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
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  vitest (tests/)  ${ms}ms`)
      if (!ok) {
        const lines = out.trim().split('\n')
        for (const line of lines.slice(-20)) console.log('        ' + line)
      }
      resolve({ file: 'vitest (tests/)', ok, skipped: false, ms, out })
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

function killProcTree(proc) {
  if (!proc || proc.killed || !proc.pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      proc.kill('SIGKILL')
    }
  } catch {
    /* 进程已退出 */
  }
}

/** 启动单个常驻 Electron 实例并顺序跑完所有共享 UI 校验脚本 */
async function runSharedUiSession(list, el, results) {
  if (list.length === 0) return
  if (list.length === 1 || !el) {
    await runPool(list, 1, el, results)
    return
  }

  const pickPort = () => 21000 + Math.floor(Math.random() * 8000)
  let appProc = null
  let port = 0
  let userData = ''

  const startShared = async () => {
    if (appProc) killProcTree(appProc)
    port = pickPort()
    userData = path.join(os.tmpdir(), `sw-shared-ui-${process.pid}-${Date.now()}`)
    fs.rmSync(userData, { recursive: true, force: true })
    fs.mkdirSync(userData, { recursive: true })
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    appProc = spawn(
      el,
      [
        '.',
        '--user-data-dir=' + userData,
        '--remote-debugging-port=' + port,
        '--disable-gpu',
        '--no-sandbox',
        ...ANTI_OCCLUSION_ARGS
      ],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const target = await waitCdpTarget(port, 30000)
    const cdp = connectCdp(target.webSocketDebuggerUrl, 30000)
    try {
      await cdp.ready
      const ready = await waitUntil(
        () => cdp.evaluate('document.body && document.body.innerText.length > 100'),
        30000,
        100
      )
      if (!ready) throw new Error('共享 Electron 会话 30s 内未就绪')
    } finally {
      try {
        cdp.ws.close()
      } catch {}
    }
  }

  try {
    await startShared()
    for (let i = 0; i < list.length; i++) {
      const f = list[i]
      if (!appProc || appProc.exitCode !== null) {
        await startShared()
      }
      const res = await runScript(f, el, { PORTIX_SHARED_CDP_PORT: String(port) })
      results.push(res)
      if (i + 1 < list.length) {
        if (!appProc || appProc.exitCode !== null) {
          await startShared()
        } else {
          try {
            await resetSharedUi(port)
          } catch {
            await startShared()
          }
        }
      }
    }
  } finally {
    if (appProc) killProcTree(appProc)
    if (userData) {
      try {
        fs.rmSync(userData, { recursive: true, force: true })
      } catch {
        /* Windows 临时文件句柄释放延迟，忽略 */
      }
    }
  }
}

async function main() {
  const suiteStart = Date.now()

  if (changedSummary) {
    console.log(
      `[增量] 检测到 ${changedSummary.changedList.length} 个改动文件 → 选中 ${target.length} 个脚本` +
        (changedSummary.runAll ? '（触及基础配置，已自动扩展为全量）' : '')
    )
  }
  if (FAST_MODE) {
    console.log('[快速] --fast 模式：跳过 Electron/CDP 脚本，仅运行纯 Node/静态/单测')
  }
  if (skippedKnown.length) {
    console.log(`跳过 ${skippedKnown.length} 个已知历史失败：${skippedKnown.join(', ')}`)
  }
  if (skippedDesktop.length) {
    console.log(`跳过 ${skippedDesktop.length} 个无头 CI 不可用的桌面鼠标脚本：${skippedDesktop.join(', ')}`)
  }

  ensureNativeBuiltOnce()

  if (!runTscOnce()) {
    console.error('tsc 编译失败，无法继续运行依赖 .tsc-verify 的脚本')
    process.exit(1)
  }

  const el = electronBin()
  const results = []

  if (SHOULD_RUN_VITEST) {
    const vitestRes = await runVitestSuite()
    results.push(vitestRes)
  }

  if (SERIAL) {
    console.log(`[调度] 串行模式（共 ${target.length} 个脚本）`)
    await runPool(target, 1, el, results)
  } else {
    const phase3Exclusive = target.filter((f) => EXCLUSIVE_SERIAL.has(f)).sort(exclusiveOrder)
    const isStaticSandboxOnly = (f) => FAST_MODE && f === 'verify-sandbox.cjs'
    const phase3Filtered = phase3Exclusive.filter((f) => !isStaticSandboxOnly(f))
    const phaseSharedUi = SHARED_UI_ELECTRON.filter((f) => target.includes(f))
    const poolable = target.filter(
      (f) => (!EXCLUSIVE_SERIAL.has(f) || isStaticSandboxOnly(f)) && !SHARED_UI_SET.has(f)
    )

    const phaseSharedStub = poolable.filter((f) => SHARED_STUB_SERIAL.has(f))
    const phaseElectron = poolable
      .filter(
        (f) =>
          !isStaticSandboxOnly(f) &&
          !SHARED_STUB_SERIAL.has(f) &&
          (NEEDS_ELECTRON.has(f) || SPAWNS_ELECTRON.has(f))
      )
      .sort((a, b) => {
        const ia = ELECTRON_HEAVY_ORDER.indexOf(a)
        const ib = ELECTRON_HEAVY_ORDER.indexOf(b)
        const ra = ia === -1 ? 999 : ia
        const rb = ib === -1 ? 999 : ib
        return ra !== rb ? ra - rb : a.localeCompare(b)
      })
    // .tsc-verify 已在 runTscOnce() 编好且不会在非独占阶段被删，把 NEEDS_TSC 并入纯 Node 池 LPT 调度，
    // 消除 verify-native-core.cjs 独自卡住后续 70+ 脚本的空等屏障
    const phaseNode = poolable
      .filter(
        (f) =>
          isStaticSandboxOnly(f) ||
          (!SHARED_STUB_SERIAL.has(f) && !NEEDS_ELECTRON.has(f) && !SPAWNS_ELECTRON.has(f))
      )
      .sort((a, b) => {
        const ia = NODE_HEAVY_ORDER.indexOf(a)
        const ib = NODE_HEAVY_ORDER.indexOf(b)
        const ra = ia === -1 ? 999 : ia
        const rb = ib === -1 ? 999 : ib
        return ra !== rb ? ra - rb : a.localeCompare(b)
      })

    console.log(
      `[调度] 高速安全并发（${IS_CI ? 'CI模式，' : ''}Node=${NODE_JOBS}，Electron=${ELECTRON_JOBS}；阶段1(node+tsc)=${phaseNode.length}+${phaseSharedStub.length}，阶段2(共享UI会话)=${phaseSharedUi.length}，阶段3(独立electron)=${phaseElectron.length}，阶段4(独占)=${phase3Filtered.length}）`
    )

    await Promise.all([
      runPool(phaseNode, NODE_JOBS, el, results),
      runPool(phaseSharedStub, 1, el, results)
    ])

    await runSharedUiSession(phaseSharedUi, el, results)

    await runPool(phaseElectron, ELECTRON_JOBS, el, results)

    await runPool(phase3Filtered, 1, el, results)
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
