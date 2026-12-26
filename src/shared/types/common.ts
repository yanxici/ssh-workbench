/**
 * ?????????????? types/* ???????????
 */

/** 文本文件编码（写回时必须与读入一致，否则中文内容会变成乱码） */
export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030'

/** 统一 IPC 返回结构：主进程永不抛异常给渲染层，统一包装 */
export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string }

export interface StorePaths {
  dataDir: string
  userData: string
}

/**
 * 任务完成通知偏好（v2.1.4）。
 *
 * 为什么四项攒成一个对象而不是散在 AppSettings 顶层：它们是同一件事
 * 「长任务跑完了要不要吵我」的四个维度，设置页里也是一个分区；散着放
 * 以后每加一个维度就要动一次 mergeSettings 的键清单。
 */
export interface TaskNotifyPrefs {
  /** 总开关：关掉后不再产生任何任务完成提示 */
  enabled: boolean
  /** 窗口失焦时发系统通知（Windows 操作中心），聚焦时只留应用内 toast */
  system: boolean
  /** 伴随提示音 */
  sound: boolean
  /**
   * 启发式「疑似任务结束」：终端静默 1.5s 以上且窗口失焦时提醒。
   *
   * 默认关闭 —— 它只能靠「没动静了」来猜，猜错就是纯噪声：用户在别的
   * 窗口看文档、设备那边 tail -f 每隔几秒吐一行，永远不触发；反过来
   * 编译到一半去倒水，回来收到一条「疑似完成」。文案里写「疑似」而不是
   * 「已完成」，就是不让它冒充确定事实。
   */
  heuristic: boolean
  /**
   * 已静音的连接 id。
   *
   * 存**连接**而不是会话：sessionId 每次启动都是新的，按会话静音的话，
   * 「重启后那条一直在刷日志的设备又开始弹」会反复发生；用户真正想要的
   * 语义是「这台设备别烦我」。
   */
  mutedConnectionIds?: string[]
}

/** 弹一条系统通知的入参（渲染层 -> 主进程） */
export interface TaskNotifyPayload {
  title: string
  body?: string
  /** 点击通知后要切过去的会话 id；空则只激活窗口、不切标签 */
  sessionId?: string
  /** 这条不响（逐条覆盖，最终是否出声还看偏好里的 sound） */
  silent?: boolean
}

/** 主进程向渲染层发起关闭前检查时的载荷（用 token 防并发/过期回应误放行） */
export interface WinCloseRequestEvent {
  token: string
}

/** 渲染层对关闭请求的回应：allow 放行、pending 正在弹窗等待用户选择、cancel 取消关闭 */
export type WinCloseReplyAction = 'allow' | 'cancel' | 'pending'

/** 渲染层回应窗口关闭请求的入参 */
export interface WinCloseReplyInput {
  token: string
  action: WinCloseReplyAction
}

/** 主进程存储降级写盘或 .portix-recover 自动恢复的非阻塞 UI 提示事件 */
export interface StoreNoticeEvent {
  kind: 'degraded-write' | 'recovered-from-backup'
  fileName: string
  code?: string
}
