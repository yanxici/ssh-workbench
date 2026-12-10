/**
 * 文件树「双击目录 → 终端 cd」压测：
 * 直接从 SessionFileTree.tsx 抽取 shellQuote / expandChain 源码转译执行（测的就是线上代码），
 * 用大量随机「恶意」路径喂给真实 bash / dash，校验：
 *   1. 引用后 shell 还原出的字符串与原路径逐字节一致
 *   2. 路径里的 ' ; $() ` && | 等不会触发命令注入（金丝雀文件不应被创建）
 *   3. 真实目录下 cd 后 pwd 与预期一致
 * 用法：node scripts/verify-cdsync.cjs [随机用例数，默认 3000]
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const ts = require('typescript')
const { readModuleSource } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
const src = `${readModuleSource(
  ROOT,
  'src/renderer/src/components/files/SessionFileTree.tsx'
).replace(/\r\n/g, '\n')}\n`

function extract(name) {
  const m = src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\r?\\n}\\r?\\n`))
  if (!m) throw new Error(`源码中找不到 ${name}`)
  return m[0]
}
const js = ts.transpileModule(
  `${extract('shellQuote')}\n${extract('expandChain')}\nmodule.exports = { shellQuote, expandChain }`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }
).outputText
const mod = { exports: {} }
new Function('module', 'exports', js)(mod, mod.exports)
const { shellQuote, expandChain } = mod.exports
const hasUnsafe = /isUnsafeForTerminal/.test(src)
const isUnsafe = hasUnsafe
  ? (() => {
      const m2 = { exports: {} }
      const j2 = ts.transpileModule(`${extract('isUnsafeForTerminal')}\nmodule.exports = isUnsafeForTerminal`, {
        compilerOptions: { module: ts.ModuleKind.CommonJS }
      }).outputText
      new Function('module', 'exports', j2)(m2, m2.exports)
      return m2.exports
    })()
  : null

let pass = 0
let fail = 0
const failures = []
function check(name, ok, detail) {
  if (ok) pass++
  else {
    fail++
    if (failures.length < 15) failures.push(`${name}: ${detail}`)
  }
}

/* ---------- 用例生成 ---------- */
const NASTY = [
  "'", '"', '\\', '$', '`', ';', '&', '|', '>', '<', '(', ')', '{', '}', '[', ']', '*', '?', '!', '#',
  '~', '%', '^', '=', ',', ' ', '\t', '\n', '-', '.', '中', '文', '😀', 'é', '$(', '${', "'\\''"
]
const ALNUM = 'abcXYZ019_'
function rnd(n) {
  return Math.floor(Math.random() * n)
}
function randomSegment() {
  const len = 1 + rnd(12)
  let s = ''
  for (let i = 0; i < len; i++) s += Math.random() < 0.5 ? NASTY[rnd(NASTY.length)] : ALNUM[rnd(ALNUM.length)]
  return s.replace(/\//g, '_')
}
function randomPath() {
  const depth = 1 + rnd(5)
  let p = ''
  for (let i = 0; i < depth; i++) p += '/' + randomSegment()
  return p
}

const N = Number(process.argv[2]) || 3000
const fixed = [
  '/',
  '/home/share',
  "/tmp/it's here",
  "/tmp/''''",
  "/tmp/a'; touch CANARY; echo '",
  '/tmp/$(touch CANARY)',
  '/tmp/`touch CANARY`',
  '/tmp/${IFS}touch${IFS}CANARY',
  '/tmp/a && touch CANARY',
  '/tmp/a | touch CANARY',
  '/tmp/\n touch CANARY',
  '/tmp/-rf',
  '/tmp/中文 目录/带 空格',
  '/' + 'x'.repeat(4000)
]
const cases = [...fixed, ...Array.from({ length: N }, randomPath)]

/* ---------- 1+2：引用还原 + 注入金丝雀（批量，每个 shell 一次进程） ---------- */
// os.tmpdir() 在 Windows 上可能是 ADMINI~1 短路径，WSL bash 的 cwd 映射不认它；
// 先展开成真实长路径，下面的相对 cd 才能落在同一目录。
const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cdsync-')))
const canary = path.join(work, 'CANARY').replace(/\\/g, '/')
const shells = ['bash', 'dash'].filter((sh) => spawnSync(sh, ['-c', 'true']).status === 0)

for (const sh of shells) {
  const script = cases.map((p) => `printf '%s\\0' ${shellQuote(p)}`).join('\n')
  // 从 stdin 执行：WSL bash 不认 C:\... 形式的脚本路径，而 cwd 会被正确映射到 /mnt/...
  const r = spawnSync(sh, [], { cwd: work, input: script, maxBuffer: 1 << 28 })
  const out = r.stdout.toString('utf8').split('\0')
  out.pop()
  check(`${sh} 退出码`, r.status === 0, `status=${r.status} stderr=${r.stderr.toString().slice(0, 200)}`)
  check(`${sh} 输出条数`, out.length === cases.length, `${out.length} != ${cases.length}`)
  cases.forEach((p, i) => check(`${sh} 还原`, out[i] === p, JSON.stringify(p) + ' → ' + JSON.stringify(out[i])))
  check(`${sh} 无注入`, !fs.existsSync(canary), '金丝雀文件被创建，存在命令注入')
}

/* ---------- 3：真实目录 cd 后 pwd 一致 ---------- */
function sanitizeDirPath(p) {
  const segs = p
    .replace(/[:*?"<>|\\]/g, '_')
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      if (seg === '.' || seg === '..') return '_'
      // Win32 会静默剥离目录名末尾的点和空格，并拦截保留设备名，导致创建后路径名不符或失败
      const cleaned = seg.replace(/[. ]+$/g, '_') || '_'
      return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(cleaned) ? `_${cleaned}` : cleaned
    })
  return path.posix.join(work.replace(/\\/g, '/'), 'dirs', ...segs)
}

const dirCases = cases
  .filter((p) => p.length < 150 && !/[\n\t]/.test(p))
  .map(sanitizeDirPath)
  .filter((d) => d.length < 220)
  .slice(0, 300)

const createdDirs = []
for (const d of dirCases) {
  try {
    fs.mkdirSync(d, { recursive: true })
    createdDirs.push(d)
  } catch {
    /* Windows 下部分字符无法建目录，跳过 */
  }
}

for (const sh of shells) {
  // 全部使用 shell 内建 cd / pwd / echo（dirCases 已过滤换行和制表符），切回 BASE="$PWD"
  // 代替子 shell `(cd ...)`：避免 Windows 下模拟 fork() 放大数百倍延迟（~215s → ~5s），
  // 仍逐个目录执行真实 cd 与 pwd -P 校验。
  // 路径相对 work 传给 shell：Win32 的 C:\... 会被 WSL bash 当成字符串吞掉反斜杠
  const lines = [
    'BASE="$PWD"',
    ...createdDirs.map((d) => {
      const rel = path.relative(work, d).replace(/\\/g, '/')
      return `if cd -- ${shellQuote(rel)}; then pwd -P; cd -- "$BASE" || exit 1; else echo FAIL; fi`
    })
  ]
  // 从 stdin 执行：-c 传大段脚本会超过 Windows 命令行长度上限
  const r = spawnSync(sh, [], { cwd: work, input: lines.join('\n'), maxBuffer: 1 << 26 })
  if (r.error) throw r.error
  const out = r.stdout.toString('utf8').split(/\r?\n/)
  out.pop()
  const okCount = out.filter((x) => x !== 'FAIL').length
  check(
    `${sh} cd 全部成功`,
    !out.includes('FAIL') && out.length === createdDirs.length,
    `成功 ${okCount}/${createdDirs.length} (out=${out.length}, status=${r.status}, stderr=${r.stderr.toString().slice(0, 200)})`
  )
}

/* ---------- 4：expandChain ---------- */
const chainCases = [
  ['/home/share', ['/home', '/home/share']],
  ['/', []],
  ['/root', ['/root']],
  ['//home//share/', ['/home', '/home/share']]
]
for (const [input, expect] of chainCases) {
  const got = expandChain(input)
  check('expandChain', JSON.stringify(got) === JSON.stringify(expect), `${input} → ${JSON.stringify(got)}`)
}

/* ---------- 5：终端控制字符（tty 行规程 / readline 会解释，引号挡不住） ---------- */
const ctrlPaths = ['/tmp/a\x03b', '/tmp/a\rrm -rf ~\r', '/tmp/\x15x', '/tmp/\x1b[200~', '/tmp/\x7f', '/tmp/a\nb']
for (const p of ctrlPaths) {
  check(
    '控制字符拦截',
    !!isUnsafe && isUnsafe(p) === true,
    hasUnsafe ? `${JSON.stringify(p)} 未被拦截` : '缺少 isUnsafeForTerminal，含控制字符的路径会原样发给终端'
  )
}
if (isUnsafe) {
  for (const p of ['/home/share', '/tmp/中文 目录', "/tmp/it's"]) {
    check('正常路径放行', isUnsafe(p) === false, `${JSON.stringify(p)} 被误拦`)
  }
}

try {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 })
} catch (e) {
  console.warn(`清理临时目录失败（不影响断言结果）：${e.message}`)
}

console.log(`shells: ${shells.join(', ') || '(无)'}  用例: ${cases.length}`)
console.log(`通过 ${pass}  失败 ${fail}`)
failures.forEach((f) => console.log('  ✗ ' + f))
process.exit(fail ? 1 : 0)
