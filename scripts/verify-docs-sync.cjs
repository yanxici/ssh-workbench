/**
 * 文档同步回归：发版时 README / CHANGELOG 必须跟着 package.json 走。
 *
 * 为什么需要这个脚本：
 *   v1.9.0 发出去以后，GitHub 上的 README 还写着 `Current: **v1.8.1**`，
 *   CHANGELOG 里根本没有 1.9.0 这一条。代码、tag、Release 日志全对，
 *   唯独两处「人打开仓库第一眼看到的东西」停在上一版。
 *
 *   根因不是某一次手滑，而是流程里的不对称：
 *     - release-notes-v<ver>.md 有 CI 硬门禁（verify-release-notes + release.yml），
 *       缺了直接红，所以它从没漏过；
 *     - README / CHANGELOG 只是 RELEASE_CHECKLIST.md §2.3 里的一个 checkbox，
 *       没有任何脚本判它，忙起来就跳过，跳过了也没有任何报错。
 *
 *   一个只在 checklist 里存在的步骤，等价于不存在。
 *
 * 判据（必须能在文档未同步时红，也就是现在这个状态）：
 *
 *   1. README.md（中文主页）的 `当前版本：**v<ver>**` 等于 package.json 的 version
 *   2. README.en.md 的 `Current: **v<ver>**` 同上
 *   3. 两份主页正文里的**其它**当前版本引用（简介段「正式版 vX」、下载表格里的
 *      `ssh-workbench-Setup-<ver>.exe` 一类文件名）也等于 version。
 *      这两处是 v2.7.5→v2.7.7 漏检的真实位置：版本行改了、简介段和下载表格
 *      停在上一版，脚本仍然全绿。
 *   4. AGENTS.md 的 `当前版本 **v<ver>**` 同上；顶部技术栈行的主版本必须等于
 *      package.json（Electron / React / xterm / Tailwind / Vite）
 *   5. 两份主页「最近更新 / Recent updates」的**第一条**必须是本版（追加到末尾不算数）
 *   6. CHANGELOG.md 有 `## [<ver>] - YYYY-MM-DD` 条目
 *   7. CHANGELOG 的 [<ver>] 条目正文 ≥ 200 字符（Release 正文发版时从这里现抽，
 *      仓库不再存 release-notes-v<ver>.md）
 *
 * 统一主线后不再有「发布库 / 实验库」两条线的对照表：原来判
 * docs/agents/repo-lines-and-pitfalls.md 的版本列，该文件已随双仓口径删除，
 * 判据改为 AGENTS.md。保留旧路径只会永远报「找不到文件」——那不是文档没同步，
 * 而是判据本身失效，属于永久性假红。
 *
 * 为什么版本区一律截到「最近更新 / Recent updates」之前：
 *   锚点之后是历史记录（`### v2.7.5 · 2026-12-09`），它必须保留旧版本号，
 *   否则翻旧账的人看不到当时的版本。要是把「全文出现过 vX」当成同步证据，
 *   历史段落会让脚本永远绿；要是把历史段落也判，则永远红。两条都不对，
 *   所以先切出「当前状态区」再判，历史段落不参与。
 *
 * 用法：node scripts/verify-docs-sync.cjs
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')

const results = []
function check(name, fn) {
  try {
    const detail = fn()
    results.push({ ok: true, name, detail })
  } catch (e) {
    results.push({ ok: false, name, detail: e.message })
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

/** 统一按 CRLF 安全的方式读：仓库里这些 md 都是 CRLF，用 \n 切会留下行尾 \r */
function readLines(rel) {
  const f = path.join(ROOT, rel)
  assert(fs.existsSync(f), `找不到 ${rel}`)
  return fs
    .readFileSync(f, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ''))
}

const { extract: extractReleaseNotes, MIN_CHARS: MIN_NOTES_CHARS } = require('./extract-release-notes.cjs')

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const VER = pkg.version

/**
 * 取「当前状态区」：文件开头到第一个「最近更新 / Recent updates」标题之前。
 *
 * 之后的 `### vX.Y.Z · 日期` 是历史记录，必须保留当时的版本号 —— 把它算进
 * 同步判据会让脚本永远红，整体跳过又会让脚本永远绿，只有切段两头都对。
 * 找不到锚点直接失败：锚点被改名意味着这段判据悄悄失效，比漏检更危险。
 */
function currentSection(rel, anchor) {
  const lines = readLines(rel)
  if (!anchor) return { rel, lines }
  const idx = lines.findIndex((l) => anchor.test(l))
  assert(idx >= 0, `${rel} 找不到当前状态区锚点 ${anchor}（历史段落边界被改了）`)
  return { rel, lines: lines.slice(0, idx) }
}

/**
 * 逐条核对当前状态区里的版本字面量。
 *
 * 每条 pattern 的捕获组都当成版本号比对；命中数必须 > 0，否则说明判据本身
 * 已经匹配不到东西（文案被改写），这种「静默通过」比直接报错更难发现。
 */
function assertVersions(section, patterns) {
  const seen = []
  const bad = []
  section.lines.forEach((line, i) => {
    for (const re of patterns) {
      const global = new RegExp(re.source, `${re.flags.replace(/g/g, '')}g`)
      for (const m of line.matchAll(global)) {
        for (const captured of m.slice(1)) {
          if (captured === undefined) continue
          seen.push(`${i + 1}:v${captured}`)
          if (captured !== VER) {
            bad.push(`${section.rel}:${i + 1} 写的是 v${captured}，package.json 是 v${VER}：${line.trim()}`)
          }
        }
      }
    }
  })
  assert(seen.length > 0, `${section.rel} 当前状态区里没有可核对的版本引用（判据已失效）`)
  assert(bad.length === 0, bad.join('；'))
  return `${section.rel} ${seen.length} 处版本引用 = v${VER}`
}

/*
 * 只认「当前状态」的固定说法，不做全文 version 扫描。
 *   - `Portix vX 提供` / `Portix vX ships`：简介段的当前版本；
 *   - `ssh-workbench-Setup-<ver>.exe` / `-portable` / `-win`：下载表格三个直链。
 * 命名说明里的 `v2.5.1`（品牌改名起点）是有意保留的历史事实，不参与判据。
 *
 * `-Setup` 后面必须再跟一个 `-` 才吃进版本号：老写法 `(?:-Setup|-)` 在
 * `ssh-workbench-Setup-2.8.0.exe` 上匹配到 `-Setup` 后发现下一位是 `-` 而不是
 * 数字，回溯到 `-` 又卡在 `S`，结果是 Setup 那一行从来没被核对过 —— 判据自己
 * 漏了最重要的一条下载直链，还一直报「N 处版本引用全部通过」。
 */
const VERSION_PATTERNS = {
  zh: [
    /Portix v([0-9]+\.[0-9]+\.[0-9]+) 提供/g,
    /正式版 v([0-9]+\.[0-9]+\.[0-9]+)/g,
    /ssh-workbench(?:-Setup-|-)([0-9]+\.[0-9]+\.[0-9]+)/g
  ],
  en: [
    /production v([0-9]+\.[0-9]+\.[0-9]+)/g,
    /^Portix v([0-9]+\.[0-9]+\.[0-9]+) ships/g,
    /ssh-workbench(?:-Setup-|-)([0-9]+\.[0-9]+\.[0-9]+)/g
  ]
}

// ── 1. README.md（中文主页）当前版本 ──────────────────────────────────
check(`README.md 当前版本 = v${VER}`, () => {
  const lines = readLines('README.md')
  const idx = lines.findIndex((l) => /^当前版本：\s*\*\*v/.test(l))
  assert(idx >= 0, 'README.md 找不到 `当前版本：**vX.Y.Z**` 行')
  const m = /^当前版本：\s*\*\*v([0-9.]+)\*\*/.exec(lines[idx])
  assert(m, `README.md:${idx + 1} 版本行格式不对：${lines[idx]}`)
  assert(
    m[1] === VER,
    `README.md:${idx + 1} 写的是 v${m[1]}，package.json 是 v${VER}（发版忘了同步）`
  )
  return `README.md:${idx + 1} v${m[1]}`
})

// ── 2. README.en.md 当前版本 ─────────────────────────────────────────
check(`README.en.md 当前版本 = v${VER}`, () => {
  const lines = readLines('README.en.md')
  const idx = lines.findIndex((l) => /^Current:\s*\*\*v/.test(l))
  assert(idx >= 0, 'README.en.md 找不到 `Current: **vX.Y.Z**` 行')
  const m = /^Current:\s*\*\*v([0-9.]+)\*\*/.exec(lines[idx])
  assert(m, `README.en.md:${idx + 1} 版本行格式不对：${lines[idx]}`)
  assert(
    m[1] === VER,
    `README.en.md:${idx + 1} 写的是 v${m[1]}，package.json 是 v${VER}（发版忘了同步）`
  )
  return `README.en.md:${idx + 1} v${m[1]}`
})

// ── 1.5 两份主页正文里的其它当前版本引用 ─────────────────────────────
// 版本行改对了、简介段和下载表格还停在上一版 —— 这正是 v2.7.5→v2.7.7 的漏检形态。
check(`README.md 正文版本引用 = v${VER}`, () =>
  assertVersions(currentSection('README.md', /^##\s*最近更新\s*$/), VERSION_PATTERNS.zh)
)

check(`README.en.md 正文版本引用 = v${VER}`, () =>
  assertVersions(currentSection('README.en.md', /^##\s*Recent updates\s*$/i), VERSION_PATTERNS.en)
)

// ── 2. 主线文档 AGENTS.md（原双仓对照表已随统一主线删除）────────────────
// 统一主线前这里判的是 docs/agents/repo-lines-and-pitfalls.md 的「两库版本列」，
// 该文件随双仓口径一并删除。留着旧路径只会得到「找不到文件」——那不是文档没
// 同步，而是判据指向了一个不该再存在的文档，属于永久性假红，所以改判 AGENTS.md。
check(`AGENTS.md 当前版本 = v${VER}`, () => {
  const lines = readLines('AGENTS.md')
  const idx = lines.findIndex((l) => /当前版本\s*\*\*v/.test(l))
  assert(idx >= 0, 'AGENTS.md 找不到 `当前版本 **vX.Y.Z**` 行')
  const m = /当前版本\s*\*\*v([0-9.]+)\*\*/.exec(lines[idx])
  assert(m, `AGENTS.md:${idx + 1} 版本行格式不对：${lines[idx]}`)
  assert(m[1] === VER, `AGENTS.md:${idx + 1} 写的是 v${m[1]}，package.json 是 v${VER}（发版忘了同步）`)
  return `AGENTS.md:${idx + 1} v${m[1]}`
})

// 技术栈主版本从 package.json 现算再比对，升级时不会遗留「文档写 45、依赖已是 47」。
// 只比主版本：小版本每升一次都要改文档的话，这条判据很快会被改成永远绿。
check('AGENTS.md / 两份 README 技术栈主版本与 package.json 一致', () => {
  const major = (name) => {
    const spec = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? ''
    const m = String(spec).match(/(\d+)/)
    assert(m, `package.json 里找不到 ${name}`)
    return m[1]
  }
  const stack = {
    electron: major('electron'),
    react: major('react'),
    '@xterm/xterm': major('@xterm/xterm'),
    tailwindcss: major('tailwindcss'),
    vite: major('vite')
  }
  const checks = [
    {
      rel: 'AGENTS.md',
      re: /Electron (\d+) \/ React (\d+) \/ xterm (\d+) \/ Tailwind CSS (\d+)[^/]*\/ Vite (\d+)/,
      keys: ['electron', 'react', '@xterm/xterm', 'tailwindcss', 'vite'],
      hint: 'AGENTS.md 顶部的 `Electron N / React N / xterm N / Tailwind N / Vite N` 技术栈行'
    },
    {
      rel: 'README.md',
      re: /<code>Electron (\d+)<\/code> · <code>React (\d+)<\/code> · <code>xterm\.js (\d+)<\/code> · <code>Tailwind CSS (\d+)<\/code> · <code>Vite (\d+)<\/code>/,
      keys: ['electron', 'react', '@xterm/xterm', 'tailwindcss', 'vite'],
      hint: 'README.md 顶部技术栈徽章行'
    },
    {
      rel: 'README.en.md',
      re: /<code>Electron (\d+)<\/code> · <code>React (\d+)<\/code> · <code>xterm\.js (\d+)<\/code> · <code>Tailwind CSS (\d+)<\/code> · <code>Vite (\d+)<\/code>/,
      keys: ['electron', 'react', '@xterm/xterm', 'tailwindcss', 'vite'],
      hint: 'README.en.md 顶部技术栈徽章行'
    }
  ]
  const bad = []
  for (const c of checks) {
    const line = readLines(c.rel).find((l) => c.re.test(l))
    if (!line) {
      bad.push(`${c.rel} 找不到技术栈行（${c.hint} 被改写后此判据失效）`)
      continue
    }
    const got = c.re.exec(line)
    c.keys.forEach((key, i) => {
      if (got[i + 1] !== stack[key]) bad.push(`${c.rel} 写的是 ${key} ${got[i + 1]}，package.json 是 ${stack[key]}`)
    })
  }
  assert(bad.length === 0, bad.join('；'))
  return `Electron ${stack.electron} / React ${stack.react} / xterm ${stack['@xterm/xterm']} / TW ${stack.tailwindcss} / Vite ${stack.vite}`
})

// ── 1.6 「最近更新 / Recent updates」首条必须是本版 ────────────────────
// 版本行、简介、下载表格都改对了，却把新版本条目追加到列表末尾，用户打开
// README 第一眼看到的仍是上一版。这条只看锚点后的第一个 `### vX.Y.Z`。
for (const [rel, label] of [
  ['README.md', 'README.md 最近更新首条'],
  ['README.en.md', 'README.en.md Recent updates 首条']
]) {
  check(`${label} = v${VER}`, () => {
    const lines = readLines(rel)
    const anchor = lines.findIndex((l) => /^##\s*(最近更新|Recent updates)\s*$/i.test(l))
    assert(anchor >= 0, `${rel} 找不到「最近更新 / Recent updates」标题`)
    const first = lines.findIndex((l, i) => i > anchor && /^###\s+v[0-9]+\.[0-9]+\.[0-9]+/.test(l))
    assert(first >= 0, `${rel} 「最近更新」段落里没有任何 \`### vX.Y.Z · 日期\` 条目`)
    const m = /^###\s+v([0-9]+\.[0-9]+\.[0-9]+)/.exec(lines[first])
    assert(m[1] === VER, `${rel}:${first + 1} 首条是 v${m[1]}，package.json 是 v${VER}（新版本条目要放最上面）`)
    return `${rel}:${first + 1} v${m[1]}`
  })
}

// 旧语言入口仍保留，避免历史链接 404；真正的版本同步只看上面两份主页。
check('README.zh-CN.md 仍跳转到中文主页', () => {
  const lines = readLines('README.zh-CN.md')
  assert(
    lines.some((l) => /\[README\.md\]\(\.\/README\.md\)/.test(l)),
    'README.zh-CN.md 不再指向 ./README.md'
  )
  return '兼容跳转正常'
})

// ── 3. CHANGELOG 有本版条目 ──────────────────────────────────────────
check(`CHANGELOG.md 有 [${VER}] 条目`, () => {
  const lines = readLines('CHANGELOG.md')
  const idx = lines.findIndex((l) => new RegExp(`^##\\s*\\[${VER.replace(/\./g, '\\.')}\\]`).test(l))
  assert(idx >= 0, `CHANGELOG.md 没有 \`## [${VER}]\` 段落（发版忘了写日志）`)
  const m = /^##\s*\[[0-9.]+\]\s*-\s*(\d{4}-\d{2}-\d{2})/.exec(lines[idx])
  assert(m, `CHANGELOG.md:${idx + 1} 条目缺日期，格式应为 \`## [${VER}] - YYYY-MM-DD\``)
  return `CHANGELOG.md:${idx + 1} [${VER}] - ${m[1]}`
})

// ── 4. 发版正文能从 CHANGELOG 抽到 ───────────────────────────────────
// Release 正文不再来自仓库里的 release-notes-v<ver>.md，而是发版时从 CHANGELOG
// 现抽。这里直接调同一个抽取器，判据与 CI 完全同源 —— 两份代码各写一套正则，
// 迟早出现「本地绿、CI 红」。
check(`CHANGELOG [${VER}] 条目可作 Release 正文`, () => {
  const body = extractReleaseNotes(VER)
  const chars = body.trim().length
  assert(chars >= MIN_NOTES_CHARS, `CHANGELOG [${VER}] 条目只有 ${chars} 字符，疑似占位符`)
  return `CHANGELOG:${VER} ${chars} 字符`
})

// ── 输出 ─────────────────────────────────────────────────────────────
const pad = (s, n) =>
  s + ' '.repeat(Math.max(0, n - [...s].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0)))
let failed = 0
console.log(`\n文档同步回归 (verify-docs-sync) — package.json v${VER}\n`)
for (const r of results) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${pad(r.name, 44)} ${r.detail}`)
  if (!r.ok) failed++
}
console.log(`\n${failed === 0 ? `全部通过 (${results.length}/${results.length})` : `失败 ${failed}/${results.length}`}\n`)
process.exit(failed === 0 ? 0 : 1)
