/**
 * 远端 POSIX 路径归一化 + 命令行 `cd` 解析 —— 零依赖纯逻辑。
 * 从 shellCwd.ts 拆出以满足文件体积门禁；shellCwd.ts 原样重导出，调用方无感知。
 */

/** 归一化远端 POSIX 路径：折叠重复斜杠、消掉 `.` / `..`、去掉尾斜杠 */
export function normalizePosix(input: string): string {
  const out: string[] = []
  for (const seg of input.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      out.pop()
      continue
    }
    out.push(seg)
  }
  return '/' + out.join('/')
}

/** 把一条简单命令切成 argv；dynamic = 含 shell 展开（$ * ? ` 等），值不可预知 */
function tokenize(segment: string): { argv: string[]; dynamic: boolean } {
  const argv: string[] = []
  let cur = ''
  let has = false
  let dynamic = false
  let quote: '"' | "'" | null = null

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]

    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '$' || ch === '`') {
        dynamic = true
        cur += ch
      } else {
        cur += ch
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      has = true
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      cur += segment[++i]
      has = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (has) {
        argv.push(cur)
        cur = ''
        has = false
      }
      continue
    }
    if (ch === '$' || ch === '`' || ch === '*' || ch === '?' || ch === '[') dynamic = true
    cur += ch
    has = true
  }
  if (has) argv.push(cur)
  // 引号没闭合：这行不完整
  if (quote !== null) dynamic = true
  return { argv, dynamic }
}

/** 按控制操作符把命令行切成简单命令（`;` `&&` `||` `|` 换行） */
function splitCommands(cmdline: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null

  for (let i = 0; i < cmdline.length; i++) {
    const ch = cmdline[i]
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '\\' && i + 1 < cmdline.length) {
      cur += ch + cmdline[++i]
      continue
    }
    if (ch === ';' || ch === '\n') {
      out.push(cur)
      cur = ''
      continue
    }
    if (ch === '&' && cmdline[i + 1] === '&') {
      out.push(cur)
      i++
      cur = ''
      continue
    }
    if (ch === '|') {
      out.push(cur)
      if (cmdline[i + 1] === '|') i++
      cur = ''
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out.map((s) => s.trim()).filter(Boolean)
}

/**
 * cd 的位置参数（跳过 `-L` / `-P` / `--` 这类选项）。
 *
 * - 返回 `string`：唯一的位置参数
 * - 返回 `null`：没有位置参数（裸 `cd`，回 home）
 * - 返回 `undefined`：位置参数多于一个 —— bash 会报 "too many arguments" 并**不动**目录，
 *   所以这一行不能跟随
 */
function cdArg(argv: string[]): string | null | undefined {
  let found: string | null = null
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') continue
    if (/^-[LPe@]+$/.test(a)) continue
    if (found !== null) return undefined
    found = a
  }
  return found
}

/** 把一个 cd 参数解析成绝对路径；不可判定时返回 null */
function resolveArg(arg: string, base: string, home: string): string | null {
  if (!arg || arg === '-') return null

  let p = arg
  if (p === '~') p = home
  else if (p.startsWith('~/')) p = home + p.slice(1)
  // ~user：查不到别人的 home
  else if (p.startsWith('~')) return null
  if (!p) return null

  if (!p.startsWith('/')) {
    // 相对路径必须有一个已知基准，否则宁可不动
    if (!base || !base.startsWith('/')) return null
    p = base.replace(/\/+$/, '') + '/' + p
  }
  return normalizePosix(p)
}

/**
 * 从一整行命令里推断 cd 之后的目录。
 *
 * @param cmdline 回车前那一行（已通过 InputTracker 的可信性检查）
 * @param base    当前已知的远端目录（相对路径的基准）
 * @param home    远端 home（`cd` / `cd ~` 的目标）
 * @returns 绝对路径；这一行没有 cd、或含变量/通配符等不可预知内容时返回 null
 *
 * 只认 `cd`：`pushd`/`z`/`j` 之类虽然也换目录，但语义依赖外部工具，猜错比不跟更糟。
 * 一行里的多个 cd（`cd /a && cd b`）取最后一个 —— 与 shell 的最终 cwd 一致。
 */
export function resolveCdPath(cmdline: string, base: string, home: string): string | null {
  const line = (cmdline ?? '').trim()
  if (!line) return null

  let result: string | null = null
  for (const segment of splitCommands(line)) {
    const { argv, dynamic } = tokenize(segment)
    if (argv.length === 0) continue

    // `builtin cd` / `command cd` 等价于 cd
    let head = argv[0]
    let from = 1
    if (head === 'builtin' || head === 'command') {
      if (argv.length < 2) continue
      head = argv[1]
      from = 2
    }
    if (head !== 'cd') continue
    if (dynamic) return null

    const arg = cdArg([head, ...argv.slice(from)])
    // undefined = 多个位置参数，shell 会报错且不换目录
    if (arg === undefined) return null
    if (arg === null) {
      // 裸 `cd` = 回 home
      if (home && home.startsWith('/')) result = normalizePosix(home)
      else return null
      continue
    }
    /*
     * 相对路径要相对**上一条 cd 的结果**解析，不是相对解析起点。
     * `cd /var && cd log` 的真实含义是 /var/log；
     * 用 base 解析会得到 /root/log，之后所有补全和文件面板都指向错误目录。
     */
    const next = resolveArg(arg, result ?? base, home)
    if (!next) return null
    result = next
  }
  return result
}

/**
 * 快速预筛：这一行里到底有没有 `cd`。
 *
 * 目的纯粹是省事 —— 绝大多数敲进去的行（`ls`、`tail -f`、`vim x`）里没有 cd，
 * 不必走完整的分词/解析，更不必为了补 home 去发一次 IPC。
 * 用词边界匹配而不是 `includes('cd')`：`abcd` / `cdrom` 不该命中。
 */
export function containsCdCommand(cmdline: string): boolean {
  return /(^|[\s;&|(`])cd($|[\s;&|)])/.test(cmdline)
}
