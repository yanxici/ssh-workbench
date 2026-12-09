/**
 * 从 OSC 0/2 窗口标题与 xterm 缓冲区提示符行里提取目录 —— 零依赖纯逻辑。
 * 从 shellCwd.ts 拆出以满足文件体积门禁；shellCwd.ts 原样重导出，调用方无感知。
 */

import { normalizePosix } from './cdParse'

/** 校验提取出的展示路径（`/`、`~`、`~/...`），排除 `~other` 与 `PROMPT_DIRTRIM` 的 `...` 截断 */
function isValidDisplayPath(raw: string): boolean {
  if (!raw) return false
  if (raw.startsWith('~')) {
    if (raw !== '~' && !raw.startsWith('~/')) return false
  } else if (!raw.startsWith('/')) {
    return false
  }
  return !raw.split('/').includes('...')
}

/**
 * 把 `~` / `~/...` / `/...` 展开成归一化后的绝对路径。
 * 缺 `home` 时无法展开 `~`，返回 null 交给调用方决定是否补查 sftp.home。
 */
export function resolveDisplayPath(rawPath: string, home: string): string | null {
  if (!isValidDisplayPath(rawPath)) return null
  if (rawPath === '~') {
    return home && home.startsWith('/') ? normalizePosix(home) : null
  }
  if (rawPath.startsWith('~/')) {
    return home && home.startsWith('/') ? normalizePosix(home + rawPath.slice(1)) : null
  }
  return normalizePosix(rawPath)
}

/**
 * 从 OSC 0 / OSC 2 窗口标题里提取目录（如 Ubuntu/Debian/RHEL/CentOS/Fedora 默认 bash 的
 * `user@host: ~/dir`、`user@host:/var/log`、`(venv) user@host: ~/app`）。
 *
 * 只认 `user@host:` 开头的标准 shell 标题格式，不猜裸路径 —— 避免 zsh preexec
 * 把正在执行的命令（如 `/usr/bin/htop`）或 vim 标题（`foo.ts (~/app) - VIM`）误判成目录。
 *
 * 返回原始路径串（`/` 开头，或 `~` / `~/...`）；无法判定时返回 null。
 */
export function parseOscTitlePath(title: string): string | null {
  if (!title) return null
  // eslint-disable-next-line no-control-regex -- 过滤协议残余控制符
  const clean = title.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!clean) return null

  const m = /^(?:\([^)]+\)\s*)?[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\s*(~(?:\/.*)?|\/.*)$/.exec(clean)
  if (!m) return null

  const raw = m[1].trimEnd()
  if (!isValidDisplayPath(raw)) return null
  // 防御编辑器/工具拼在后面的标题尾巴（如 `user@host: ~/app - VIM`）
  if (/\s-\s+(?:n?vim|vi|nano|emacs|less|man|htop|top|tmux|screen)$/i.test(raw)) return null
  return raw
}

export interface ParsedPromptLine {
  /** 剥掉提示符后剩下的命令文本（可能为空串） */
  command: string
  /** 如果提示符里直接带着完整路径（~ / ~/... / /...），提取出来作基准/校正 */
  promptPath: string | null
}

/** 交互式子程序（非本地 shell）的提示符，里面的 `cd` 不改变 shell cwd */
const NON_SHELL_PROMPT =
  /(?:^|[\s(])(?:s?ftp|lftp|tftp|mysql|mariadb|psql|sqlite3?|redis|mongo|gdb|lldb|python\d*|ipython|node|irb|pry|lua|telnet)\s*>$/i

/**
 * 从 xterm 缓冲区当前逻辑行里剥出「提示符路径 + 实际执行的命令行」。
 *
 * 为什么需要它：Tab 补全（`cd data<Tab>` → `cd dataEMB/`）与方向键翻历史都会让
 * `InputTracker` 把整行标成不可信；但在回车那一瞬，远端 shell 已经把补全/翻出的
 * 最终命令回显到 xterm 缓冲区里了。读取这一行就能覆盖无 OSC 0/7 的设备
 * （BusyBox / Alpine / OpenWrt / 精简容器）。
 */
export function parsePromptLine(bufferLine: string): ParsedPromptLine | null {
  if (!bufferLine) return null
  // eslint-disable-next-line no-control-regex -- 防御残余控制符
  const line = bufferLine.replace(/[\u0000-\u001f\u007f]/g, '').trimEnd()
  if (!line) return null

  // 1) 标准 `user@host:<path>[$#%]`（Ubuntu / Debian / BusyBox / OpenWrt 最常见）
  const userHost =
    /^(?:\([^)]+\)\s*)?[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\s*(~(?:\/[^$#%>]*)?|\/[^$#%>]*)\s*[$#%](?:\s+(.*))?$/.exec(
      line
    )
  if (userHost) {
    const rawPath = userHost[1].trimEnd()
    return {
      command: (userHost[2] ?? '').trim(),
      promptPath: isValidDisplayPath(rawPath) ? rawPath : null
    }
  }

  // 2) 方括号 `[user@host <dir>][$#%]`（RHEL / CentOS / Arch / Fedora 默认）
  //    只有 `<dir>` 以 `/` 或 `~` 开头才当作完整路径（`\W` 只有基名时不采信）
  const bracketed =
    /^(?:\([^)]+\)\s*)?\[[A-Za-z0-9._-]+@[A-Za-z0-9._-]+\s+([^\]]+)\]\s*[$#%](?:\s+(.*))?$/.exec(
      line
    )
  if (bracketed) {
    const raw = bracketed[1].trim()
    return {
      command: (bracketed[2] ?? '').trim(),
      promptPath: isValidDisplayPath(raw) ? raw : null
    }
  }

  // 3) oh-my-zsh robbyrussell 风格：`➜  <dir> [git:(...) [✗]] <cmd>`
  const omz = /^➜\s+(\S+)(?:\s+git:\([^)]+\)(?:\s+✗)?)?\s+(.*)$/.exec(line)
  if (omz) {
    const raw = omz[1].trim()
    return {
      command: omz[2].trim(),
      promptPath: isValidDisplayPath(raw) ? raw : null
    }
  }

  // 4) 通用单行提示符：`<prefix><sigil> <cmd>`（如 `/ # cd /etc`、`$ cd foo`、`❯ cd sub`）
  const generic = /^([^\n]*?)([$#%>❯»])(?:\s+(.*))?$/.exec(line)
  if (generic) {
    const prefix = generic[1]
    const sigil = generic[2]
    const cmd = (generic[3] ?? '').trim()
    if (sigil === '>' && (prefix.endsWith('>>') || NON_SHELL_PROMPT.test(prefix + sigil))) {
      return null
    }
    const pathMatch = /(?:^|\s)(~(?:\/\S*)?|\/\S*)\s*$/.exec(prefix)
    const raw = pathMatch?.[1] ?? ''
    return {
      command: cmd,
      promptPath: isValidDisplayPath(raw) ? raw : null
    }
  }

  return null
}
