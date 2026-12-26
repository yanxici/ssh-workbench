/**
 * 错误日志（用户可见 + 可导出）。
 *
 * 和 boot.log 的分工：
 * - boot.log：启动期诊断，纯文本，给开发看，用户不知道它存在；
 * - 本模块：运行期错误，结构化，**用户在「错误日志」面板里能直接看到并复制**。
 *
 * 设计要点：
 * 1. 去重聚合 —— 同一个「来源+标题+详情」只记一条并累加 count。
 *    真实场景里一次断网会刷出几十条同样的 IPC 失败，不去重的话
 *    日志文件几秒就废了，用户也对着一堆重复条目无从下手。
 * 2. 上限裁剪 —— 最多保留 MAX_ENTRIES 条，超了丢最旧的。
 *    错误日志不该成为磁盘隐患。
 * 3. 绝不记录敏感内容 —— 密码、私钥、token 只在 detail 出现时必须先脱敏。
 *    这里做一层兜底过滤，避免调用方漏处理。
 */

import { app } from 'electron'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ErrorEntry, ErrorLogStats } from '@shared/types'
import { JsonStore, dataDir, onStoreCorrupt, onStoreNotice } from './jsonStore'

/** 最多保留条数 */
const MAX_ENTRIES = 500
/** detail 最大长度，防止超长堆栈占满文件 */
const MAX_DETAIL = 2000
/** 相同错误的聚合窗口：窗口内重复出现只累加 count */
const DEDUPE_WINDOW_MS = 5 * 60 * 1000

const store = new JsonStore<ErrorEntry[]>(join(dataDir(), 'error-log.json'), () => [])

/**
 * 脱敏：把可能混进 detail 的敏感值替换掉。
 *
 * 为什么要在这一层做：调用方可能把整个 ConnectConfig、命令行参数、
 * 甚至私钥内容塞进 error.message。日志是会被用户复制发给别人的东西，
 * 一旦带上明文密码就是安全事故。
 */
/**
 * 敏感键名。三处规则共用同一份清单 —— 以前 JSON 分支和带引号分支各写一份，
 * 结果 pwd / proxy_password / apiKey 只在其中一条里生效，换个写法就漏。
 */
const SECRET_KEY =
  'password|passwd|pwd|passphrase|proxyPassword|proxy_passwd|proxy_password|secret|token|apikey|api_key'

/*
 * 三条规则预先编译到模块级。
 *
 * 关键在 Rule 1 的两个分支必须**严格互斥**：旧写法 (?:\\.|(?!\2).)* 里，一个反斜杠
 * 同时能被「转义对」和「普通字符」两条路吃掉，回溯成 Fibonacci O(phi^n)：n=45 个
 * 反斜杠能让主进程卡死 30 秒以上（错误日志本来是救火用的，不能被一行日志打死）。
 * 现在分支一是「反斜杠 + 任意字符」，分支二是「非反斜杠」，互斥后线性；
 * 顺带用 [\s\S] 让多行引号密码也能整段吃掉。
 */
const QUOTED_VALUE_RE = new RegExp(
  `((?:${SECRET_KEY})\\s*[=:]\\s*)(['"])(?:\\\\[\\s\\S]|(?!\\2)[^\\\\])*\\2`,
  'gi'
)
/** 无引号 KV：口令到空白/分隔符为止 */
const PLAIN_VALUE_RE = new RegExp(`((?:${SECRET_KEY})\\s*[=:]\\s*)([^\\s,;'"\x60\\]}]+)`, 'gi')
/** JSON 片段："password":"xxx"，引号内的 \\" 不能让匹配提前结束 */
const JSON_VALUE_RE = new RegExp(
  `("(?:${SECRET_KEY})"\\s*:\\s*")((?:\\\\[\\s\\S]|[^"\\\\])*)(")`,
  'gi'
)

function redact(text: string): string {
  return (
    text
      /*
       * 普通 KV：password=xxx / proxy_passwd: xxx。
       * 先处理**带引号**的值，否则含空格或分号的口令会在空格处被截断，
       * 剩下半截照样明文留在日志里。
       */
      .replace(QUOTED_VALUE_RE, '$1$2***$2')
      .replace(PLAIN_VALUE_RE, '$1***')
      /* JSON 片段："password":"xxx" */
      .replace(JSON_VALUE_RE, '$1***$3')
      /*
       * URL 里的凭据：http://user:pass@host:port。
       * 用户名里可能带 : 或 /（百分号编码），旧写法 [^\s/:@]+ 漏掉这些；
       * 这里整体吃掉 @ 之前的所有非空白字符，只保留协议头。
       */
      /*
       * 但必须在 ? / # 之前停下：旧写法 [^\s/]* 会把
       * https://<host>?email=a@b.com 截成 https://***@b.com ——
       * 该脱的没脱，有用的 URL 还毁了。
       */
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, '$1***@')
      // PRIVATE KEY 块整体抹掉
      .replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
        '[PRIVATE KEY REDACTED]'
      )
      /*
       * 被 clip() 截断的半截私钥：没有 END 行，上面的块匹配不到，
       * 于是前几行 base64 原样留在日志里。OPENSSH 与 PEM 两种头都要认。
       */
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g, '[PRIVATE KEY REDACTED]')
  )
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const suffix = `…（截断，共 ${text.length} 字符）`
  return text.slice(0, Math.max(0, max - suffix.length)) + suffix
}

export interface RecordErrorInput {
  level?: 'error' | 'warn'
  /** 来源标记：'ipc:conn:save' / 'renderer' / 'main' 之类 */
  source: string
  /** 人话标题 */
  title: string
  detail?: string
}

/**
 * 记录一条错误。返回记录本身（便于调用方回读）。
 *
 * 这个函数**永不抛异常**：错误日志自己出错时不能反过来搞崩主流程，
 * 所有异常在内部吞掉。
 */
export async function recordError(input: RecordErrorInput): Promise<ErrorEntry | null> {
  try {
    const now = Date.now()
    /*
     * title 也要脱敏：调用方经常把 e.message 直接当 title 传进来
     * （那一行里同样可能带着 password=xxx），只洗 detail 等于白洗。
     */
    const title = redact(String(input.title))
    const detail = input.detail
      ? clip(redact(clip(String(input.detail), MAX_DETAIL)), MAX_DETAIL)
      : undefined
    const level = input.level ?? 'error'
    let saved: ErrorEntry | null = null

    await store.update((list) => {
      // 聚合窗口内相同内容：累加 count，不新增条目
      const dupIdx = list.findIndex(
        (e) =>
          e.source === input.source &&
          e.title === title &&
          e.detail === detail &&
          now - e.lastAt < DEDUPE_WINDOW_MS
      )

      if (dupIdx >= 0) {
        const next = [...list]
        next[dupIdx] = {
          ...next[dupIdx],
          count: next[dupIdx].count + 1,
          lastAt: now
        }
        saved = next[dupIdx]
        return next
      }

      const entry: ErrorEntry = {
        id: randomUUID(),
        at: now,
        lastAt: now,
        level,
        source: input.source,
        title,
        detail,
        count: 1,
        version: app.getVersion()
      }
      saved = entry
      // 新的排前面，超限从尾部（最旧）裁掉
      return [entry, ...list].slice(0, MAX_ENTRIES)
    })

    return saved
  } catch {
    // 错误日志自身失败时静默：不能因为记日志把业务搞崩
    return null
  }
}

/*
 * 数据文件损坏的回执。
 *
 * jsonStore 发现某个 JSON 解析不了时会把它改名成 .corrupt-<ts> 然后当成空数据
 * 继续跑 —— 对用户来说就是「连接/分组/设置凭空清空」。这里把它落到错误日志，
 * 用户至少能在面板里看到哪份文件坏了、备份叫什么，而不是一脸茫然。
 *
 * 用 warn 而不是 error：应用没崩，功能靠空数据降级继续可用。
 */
onStoreCorrupt(({ file, backup }) => {
  // 只报文件名，不把完整路径写进用户会复制外发的日志里
  const name = file.slice(Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/')) + 1)
  void recordError({
    level: 'warn',
    source: 'store:corrupt',
    title: `数据文件损坏，已隔离为备份：${name}`,
    detail:
      `原文件解析失败（不是本应用写入的合法 JSON）。` +
      `已改名为 ${backup}，本次以空数据启动。` +
      `如需人工恢复，可检查该备份文件；删除它就是放弃这份数据。`
  })
})

onStoreNotice((notice) => {
  if (notice.kind === 'degraded-write') {
    void recordError({
      level: 'warn',
      source: 'store:degraded',
      title: `原子重命名被拦截，已切换安全直写：${notice.fileName}`,
      detail: `系统返回 ${notice.code ?? 'EACCES'}（常见于端点 DLP/杀软拦截 rename）；写入前已尽力同步 .portix-recover 保护原数据。`
    })
  } else {
    void recordError({
      level: 'warn',
      source: 'store:recover',
      title: `已从恢复备份自动还原数据文件：${notice.fileName}`,
      detail: `主文件缺失或损坏，已自动从 .portix-recover 备份还原并写回主文件。`
    })
  }
})

/** 读取全部（新的在前） */
export async function listErrors(): Promise<ErrorEntry[]> {
  return store.read()
}

/** 清空 */
export async function clearErrors(): Promise<void> {
  await store.update(() => [])
}

/** 删除单条 */
export async function deleteError(id: string): Promise<void> {
  await store.update((list) => list.filter((e) => e.id !== id))
}

/** 统计：总数 + 按来源聚合 */
export async function errorStats(): Promise<ErrorLogStats> {
  const list = await store.read()
  const map = new Map<string, number>()
  let total = 0
  for (const e of list) {
    map.set(e.source, (map.get(e.source) ?? 0) + e.count)
    total += e.count
  }
  return {
    total,
    bySource: [...map.entries()]
      .map(([source, count]) => ({ source, count }))
      .sort((a, b) => b.count - a.count)
  }
}

/** 导出为纯文本（用户能直接贴给同事/提 issue） */
export async function exportErrorsText(): Promise<string> {
  const list = await store.read()
  if (list.length === 0) return '（没有错误记录）'
  const lines: string[] = [
    `Portix 错误日志`,
    `应用版本：${app.getVersion()}`,
    `导出时间：${new Date().toLocaleString()}`,
    `共 ${list.length} 类错误`,
    ''.padEnd(60, '=')
  ]
  for (const e of list) {
    lines.push('')
    lines.push(`[${e.level.toUpperCase()}] ${new Date(e.at).toLocaleString()}  ×${e.count}`)
    if (e.lastAt !== e.at) lines.push(`最近一次：${new Date(e.lastAt).toLocaleString()}`)
    lines.push(`来源：${e.source}`)
    lines.push(`标题：${e.title}`)
    if (e.detail) lines.push(`详情：${e.detail}`)
  }
  return lines.join('\n')
}

/** 暴露给测试：脱敏函数单独可测 */
export const __redactForTest = redact
