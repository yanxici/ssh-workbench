/**
 * 每个会话的「终端当前目录」。
 *
 * 数据来源四处（解析逻辑都在 `@/lib/shellCwd`，这里只负责状态与时序守卫）：
 *   1. 用户敲的那行 `cd`（乐观值，0 延迟；Tab 补全 / 方向键历史时从 xterm 缓冲区行兜底）；
 *   2. 远端 shell 上报的 OSC 7（权威值，配了 shell-integration 才有）；
 *   3. 远端 shell 的 OSC 0 / OSC 2 窗口标题（Ubuntu / Debian / RHEL 等默认自带）；
 *   4. 会话初始的 home（只做相对路径的基准，不覆盖已有值）。
 *
 * 为什么要有 seq：`cd /a` → 用户手动在侧栏逛到 /etc → 再 `cd /a`，
 * 路径没变但「用户又 cd 了一次」这个事件必须让侧栏重新跳回去。只比较路径串
 * 是看不出这次事件的，所以显式 `cd` 每次都递增序号；而被动上报（OSC 7 /
 * OSC 0/2 标题 / 提示符路径）每条命令后都会重复触发，只在路径真变了时才递增，
 * 避免用户在侧栏逛别的目录时，终端里敲一下 `ls` 就被拽回去。
 *
 * 为什么不放进 sessionStore：`cd` 一次就写一次，sessionStore 的订阅者（标签栏、
 * 状态栏、技能面板……）会被无谓唤醒；而且 cwd 是「终端运行态」，不参与持久化。
 */
import { create } from 'zustand'
import {
  createInputTracker,
  parseOsc7,
  parseOscTitlePath,
  parsePromptLine,
  resolveCdPath,
  resolveDisplayPath,
  containsCdCommand,
  type InputTracker
} from '@/lib/shellCwd'
import { call } from '@/lib/ipc'
import { cachedHome, forgetHome, rememberHome } from '@/lib/remoteHome'
import { normalizeRemoteDir } from '@/lib/uploadDir'

interface CwdState {
  /** sessionId → 绝对路径 */
  path: Record<string, string>
  /** sessionId → 写入序号（订阅方用它判断「有没有发生过 cd」） */
  seq: Record<string, number>
  /** 直接落一个已知路径并递增 seq（显式 cd 或路径真变化时） */
  setPath: (sessionId: string, dir: string) => void
  /** 只在还没有值时落基准（不递增 seq，不触发跟随） */
  seedPath: (sessionId: string, dir: string) => void
  /** 重连复用同一 sessionId：清旧目录但保留单调 seq */
  clearPath: (sessionId: string) => void
  forget: (sessionId: string) => void
}

export const useCwdStore = create<CwdState>()((set, get) => ({
  path: {},
  seq: {},

  setPath: (sessionId, dir) => {
    const next = normalizeRemoteDir(dir)
    if (!next) return
    // 路径没变也照样递增 seq：这是一次「明确发生了 cd」的事件，侧栏该跳回去
    set((s) => ({
      path: { ...s.path, [sessionId]: next },
      seq: { ...s.seq, [sessionId]: (s.seq[sessionId] ?? 0) + 1 }
    }))
  },

  seedPath: (sessionId, dir) => {
    const next = normalizeRemoteDir(dir)
    if (!next) return
    if (get().path[sessionId]) return
    set((s) => ({ path: { ...s.path, [sessionId]: next } }))
  },

  clearPath: (sessionId) => {
    set((s) => {
      if (!(sessionId in s.path)) return s
      const path = { ...s.path }
      delete path[sessionId]
      return { path }
    })
  },

  forget: (sessionId) => {
    trackers.delete(sessionId)
    eventGen.delete(sessionId)
    set((s) => {
      const path = { ...s.path }
      const seq = { ...s.seq }
      delete path[sessionId]
      delete seq[sessionId]
      return { path, seq }
    })
  }
}))

/* ------------------------------------------------------------------ *
 *  代际守卫：缺 home 缓存时要异步 await sftp.home，防止旧事件晚回写覆盖新目录
 * ------------------------------------------------------------------ */

const eventGen = new Map<string, number>()

function bumpGen(sessionId: string): number {
  const next = (eventGen.get(sessionId) ?? 0) + 1
  eventGen.set(sessionId, next)
  return next
}

function isCurrentGen(sessionId: string, gen: number): boolean {
  return eventGen.get(sessionId) === gen
}

/**
 * 被动上报写入（OSC 7 / OSC 0/2 标题 / 提示符路径）：
 * - 已有路径且未变 → 静默跳过（敲 ls 不拽走侧栏）；
 * - 已有路径且变了 → setPath 递增 seq，触发侧栏跟随；
 * - 尚未有路径 → 若等于 home 或还未知 home 则只 seedPath，否则视为已离开 home 并触发跟随。
 */
function syncPassiveCwd(sessionId: string, dir: string, homeHint?: string): void {
  const next = normalizeRemoteDir(dir)
  if (!next) return
  const store = useCwdStore.getState()
  const prev = store.path[sessionId]
  if (!prev) {
    const home = normalizeRemoteDir(homeHint || cachedHome(sessionId))
    if (home && next !== home) {
      store.setPath(sessionId, next)
    } else {
      store.seedPath(sessionId, next)
    }
    return
  }
  if (prev === next) return
  store.setPath(sessionId, next)
}

/* ------------------------------------------------------------------ *
 *  输入追踪：把每一行命令喂进来，遇到 cd 就更新 cwd
 * ------------------------------------------------------------------ */

const trackers = new Map<string, InputTracker>()

function trackerOf(sessionId: string): InputTracker {
  let t = trackers.get(sessionId)
  if (!t) {
    t = createInputTracker()
    trackers.set(sessionId, t)
  }
  return t
}

/**
 * 立刻清空某会话的未提交命令行缓冲（终端处于密码/口令提示行或备用屏时调用，
 * 防止敏感粘贴字节残留在本地行缓冲或被后续回车拼成历史记录）。
 */
export function clearTerminalInputBuffer(sessionId: string): void {
  trackers.get(sessionId)?.reset()
}

/**
 * 把用户输入喂给追踪器；遇到回车且这一行能确定是 `cd <已知路径>` 时更新 cwd。
 *
 * @param data       xterm onData 的原始字节（也允许调用方把「程序代发的一条命令 + \r」塞进来）
 * @param activeLine 回车瞬间 xterm 正常缓冲区光标所在逻辑行（Tab 补全 / 方向键翻历史时用来兜底）
 */
export function feedTerminalInput(
  sessionId: string,
  data: string,
  activeLine?: string | null
): void {
  const line = trackerOf(sessionId).feed(data)
  const hasEnter = /[\r\n]/.test(data)
  const parsed = hasEnter && activeLine ? parsePromptLine(activeLine) : null

  if (line) {
    if (containsCdCommand(line)) {
      void applyCommandLine(sessionId, line, parsed?.promptPath ?? null)
    } else if (parsed?.promptPath) {
      void applyPassiveRawPath(sessionId, parsed.promptPath)
    }
    return
  }

  if (hasEnter && parsed) {
    // Tab 补全 / 方向键历史让 InputTracker 放弃了这一行：用缓冲区完整命令行兜底
    if (parsed.command && containsCdCommand(parsed.command)) {
      void applyCommandLine(sessionId, parsed.command, parsed.promptPath)
    } else if (parsed.promptPath) {
      void applyPassiveRawPath(sessionId, parsed.promptPath)
    }
  }
}

async function applyCommandLine(
  sessionId: string,
  line: string,
  promptPath: string | null = null
): Promise<void> {
  if (!containsCdCommand(line)) return
  const gen = bumpGen(sessionId)

  const store = useCwdStore.getState()
  let home = cachedHome(sessionId)
  const promptBase = promptPath ? resolveDisplayPath(promptPath, home) : null
  const base = promptBase || store.path[sessionId] || home || ''

  let target = resolveCdPath(line, base, home)
  if (!target && !home) {
    /*
     * `cd` 不带参数、`cd ~`、或基于 `~/...` 提示符的相对 `cd` 需要 home 才能解析。
     * 这一步很便宜（主进程有缓存），而且只在缺基准的行上才发生。
     */
    const got = normalizeRemoteDir(await call(window.api.sftp.home(sessionId), { silent: true }))
    if (!got || !isCurrentGen(sessionId, gen)) return
    home = got
    rememberHome(sessionId, home)
    const nextPromptBase = promptPath ? resolveDisplayPath(promptPath, home) : null
    target = resolveCdPath(line, nextPromptBase || base || home, home)
  }
  if (target && isCurrentGen(sessionId, gen)) store.setPath(sessionId, target)
}

async function applyPassiveRawPath(sessionId: string, rawPath: string): Promise<void> {
  const gen = bumpGen(sessionId)
  let home = cachedHome(sessionId)
  let resolved = resolveDisplayPath(rawPath, home)
  if (!resolved && rawPath.startsWith('~') && !home) {
    const got = normalizeRemoteDir(await call(window.api.sftp.home(sessionId), { silent: true }))
    if (!got || !isCurrentGen(sessionId, gen)) return
    home = got
    rememberHome(sessionId, home)
    resolved = resolveDisplayPath(rawPath, home)
  }
  if (!resolved || !isCurrentGen(sessionId, gen)) return
  syncPassiveCwd(sessionId, resolved, home)
}

/**
 * OSC 7 到达：`file://host/path`。
 *
 * 远端 shell 配了 shell-integration（`/etc/profile.d/vte.sh`、oh-my-zsh 的
 * osc7 插件等）时会主动上报，这是比本地解析更权威的值，目录真变了就覆盖。
 */
export function applyOsc7(sessionId: string, payload: string): void {
  const dir = parseOsc7(payload)
  if (!dir) return
  bumpGen(sessionId)
  syncPassiveCwd(sessionId, dir)
}

/**
 * OSC 0 / OSC 2 窗口标题到达（如 Ubuntu/Debian/RHEL 默认 bash 的 `user@host: ~/dir`）。
 *
 * 覆盖 Tab 补全、方向键历史、`cd -`、`pushd`/`popd`、别名与脚本切目录，
 * 也能在 `cd nonexistent` 失败后自动校正回真实目录。
 */
export function applyOscTitle(sessionId: string, title: string): void {
  const rawPath = parseOscTitlePath(title)
  if (!rawPath) return
  void applyPassiveRawPath(sessionId, rawPath)
}

/** 会话开始时把 home 落成相对路径的基准（已有值不覆盖） */
export function seedCwdFromHome(sessionId: string, home: string): void {
  useCwdStore.getState().seedPath(sessionId, home)
}

/**
 * 重连复用同一 sessionId 时重置目录上下文：
 * 新 shell 从 home 重新开始，必须清掉断线前的过期路径与输入缓冲，
 * 但**绝不能把 seq 归零** —— FileExplorer 的 followedSeqRef 仍停在旧序号上，
 * 归零会导致重连后的前 N 次 cd 全部被 `seq <= followedSeq` 静默吞掉。
 */
export function resetSessionCwd(sessionId: string): void {
  trackers.delete(sessionId)
  bumpGen(sessionId)
  forgetHome(sessionId)
  useCwdStore.getState().clearPath(sessionId)
}

/**
 * 会话结束时把它的 cwd 与输入追踪器一起丢掉。
 *
 * 不丢的后果不是「多占几 KB」而是**串台**：重连会沿用同一个 sessionId，
 * 新连上的机器第一次打开文件面板就会停在上一条连接最后待的目录上。
 */
export function forgetCwd(sessionId: string): void {
  useCwdStore.getState().forget(sessionId)
  forgetHome(sessionId)
}
