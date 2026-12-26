/* ------------------------------------------------------------------ *
 *  SSH 连接
 * ------------------------------------------------------------------ */

export type AuthType = 'password' | 'privateKey' | 'agent' | 'none'

/**
 * 连接类型。
 *
 * 用同一个 Connection 实体承载两种连接，而不是并列两套实体：
 * 分组、标签、色标、备注、最近使用时间、搜索、批量打标签、导入导出
 * 这些能力对两种连接完全一样，拆两套就要复制一遍。
 *
 * 缺省（undefined）一律按 'ssh' 处理 —— V1.x 存下来的连接没有这个字段，
 * 不做数据迁移，读取时就地兜底。
 */
export type ConnKind = 'ssh' | 'serial' | 'local'

export type SerialDataBits = 5 | 6 | 7 | 8
export type SerialStopBits = 1 | 1.5 | 2
export type SerialParity = 'none' | 'even' | 'odd' | 'mark' | 'space'
export type SerialFlowControl = 'none' | 'hardware' | 'software'
/** 串口字符编码。现场设备大量是 GBK（国产模组、老工控屏），UTF-8 会显示成乱码 */
export type SerialCharset = 'utf-8' | 'gbk' | 'gb18030'
/**
 * 发送时追加的换行。
 *
 * 必须是配置项而不是写死 CR：U-Boot / BusyBox 认 LF，多数 MCU 的 AT 通道认 CR，
 * 而 Windows 串口工具惯用 CRLF。认 CR 的设备收到 CRLF 会当成两次回车，
 * 直接执行两遍命令 —— 在设备上是实打实的副作用。
 */
export type SerialNewline = 'cr' | 'lf' | 'crlf'

/** 串口连接参数（仅 kind = 'serial' 时有值） */
export interface SerialConfig {
  /** 端口路径：Windows 为 COM3，Linux/macOS 为 /dev/ttyUSB0 */
  path: string
  baudRate: number
  dataBits: SerialDataBits
  stopBits: SerialStopBits
  parity: SerialParity
  flowControl: SerialFlowControl
  charset: SerialCharset
  newline: SerialNewline
  /**
   * 打开端口时是否拉 DTR 触发设备复位。
   *
   * 默认关闭。ESP32 / STM32 / Arduino 的自动下载电路会把 DTR 接到 EN 脚，
   * 一拉就重启 —— 用户只是想看日志，结果把设备重启了，在现场是事故。
   */
  autoReset?: boolean
  /**
   * 逐字符发送间隔（毫秒），0 / 缺省 = 整段直发。
   *
   * 为什么需要：往 U-Boot 提示符或 9600 波特率的老设备上粘贴一整条长命令时，
   * 对端常常来不及收 —— 缓冲区溢出的表现是中间几个字符凭空消失，
   * 用户看到的命令和发出去的不是同一条，排查时极易误判成设备问题。
   * 加上字符间隔后，发送节奏由本端控制，等价于「手敲得慢一点」。
   *
   * 上限见 serialTiming.ts 的 SERIAL_MAX_CHAR_DELAY_MS：延迟是按字符累加的，
   * 允许填大值等于允许把一次粘贴变成几分钟的无响应。
   */
  charDelayMs?: number
  /**
   * 每个换行之后的追加间隔（毫秒），0 / 缺省 = 不加。
   *
   * 有些设备（AT 通道、bootloader 菜单）要「执行完这一行才回 OK」，
   * 连发多条命令时即使逐字符间隔够大，行与行之间仍会撞车。
   */
  lineDelayMs?: number
  /**
   * USB 身份，用于拔插后找回同一台设备。
   *
   * 优先 serialNumber（芯片出厂唯一），退而求其次 pnpId（含 VID/PID/序列号，
   * 但某些廉价 CH340 的 pnpId 只有 VID/PID，同型号两个设备就分不开），
   * 两者都没有时只能退回 COM 号 —— 那时拔插后可能连到别的设备上，
   * 见 resolveSerialPath 的注释。
   */
  usbSerialNumber?: string
  usbPnpId?: string
  /**
   * 端口待确认：导入别人的连接、或插拔后原端口消失且无法用 USB 身份匹配时置位。
   * 渲染层据此提示「请重新选择端口」，而不是拿着一个不存在的 COM 号去连。
   */
  pathPending?: boolean
}

export interface ProxyConfig {
  type: 'socks5' | 'http'
  host: string
  port: number
  username?: string
  password?: string
}

export interface Connection {
  id: string
  name: string
  /** 连接类型；缺省按 'ssh' 处理 */
  kind?: ConnKind
  /**
   * SSH 主机。
   *
   * 串口连接保留这个字段但存空串 —— 不改成可选，因为可选会让所有读
   * conn.host 的地方（连接配置构建、指纹校验、跳板、导入导出、搜索）
   * 全部需要收窄，扩散面几十处，而收益只是"类型上更诚实"。
   * 语义上：host / port / username / authType 只对 kind='ssh' 有意义，
   * 串口连接的界面与逻辑一律先看 kind 再决定读不读这些字段。
   */
  host: string
  port: number
  username: string
  authType: AuthType
  /** 私钥文件路径（authType = privateKey） */
  privateKeyPath?: string
  /** 串口参数（kind = 'serial'） */
  serial?: SerialConfig
  /** 分组名，'/' 分隔表示层级 */
  group: string
  tags: string[]
  /** 列表左侧色标（十六进制） */
  color?: string
  remark?: string
  /** 跳板机链（ProxyJump），存的是其他 Connection 的 id，按顺序跳 */
  proxyJump?: string[]
  proxy?: ProxyConfig
  /** 启用老设备兼容算法（旧固件只支持 group1-sha1 / ssh-dss / 3des-cbc 等） */
  legacyAlgorithms?: boolean
  /** 启用 SSH Agent 转发（agentForward；默认关，仅建议在可信主机开启） */
  forwardAgent?: boolean
  /** 启用 SSH 延迟压缩（zlib@openssh.com；默认关，高延迟窄带链路按需开启） */
  compression?: boolean
  lastUsedAt?: number
  createdAt: number
  updatedAt: number
}

/** 系统枚举到的串口（SerialPort.list() 的投影，只保留用得上的字段） */
export interface SerialPortInfo {
  path: string
  manufacturer?: string
  serialNumber?: string
  pnpId?: string
  locationId?: string
  productId?: string
  vendorId?: string
}

/* ---------- 连接导出 / 导入（发给同事直接可用） ---------- */

export interface ConnExportOptions {
  /** 只导出这些分组；缺省 = 全部 */
  groups?: string[]
  /** 是否带上密码与私钥（不带则对方需自行补全凭据） */
  includeSecrets: boolean
  /** 设置后用口令加密整个文件 */
  passphrase?: string
}

export interface ConnExportResult {
  canceled: false
  path: string
  count: number
  /** 打包的私钥文件数（相同私钥只存一份） */
  keyCount: number
  /** 密码登录但本机没有可用密码的连接数 */
  noPassword: number
  /** 私钥登录但私钥文件找不到的连接数 */
  missingKeys: number
  /** 跳板机不在导出范围内、被去掉的引用数 */
  droppedJumps: number
}

/** skip = 跳过重复；overwrite = 覆盖重复；replace = 清空现有连接并用备份整体替换 */
export type ConnImportMode = 'skip' | 'overwrite' | 'replace'

/** 外部客户端导入不带密码，仅支持合并（跳过/覆盖重复） */
export type ExternalImportMode = 'skip' | 'overwrite'

export interface ConnImportPreview {
  path: string
  encrypted: boolean
  exportedAt?: number
  count: number
  groups: Array<{ name: string; count: number }>
  /** 与本机现有连接重复的条数 */
  duplicates: number
  keyCount: number
  /** 带凭据（密码 / 私钥）的连接数 */
  withSecrets: number
  /** 字段不合法被忽略的条数 */
  invalid: number
  /** 串口连接数 */
  serialCount: number
  /**
   * 其中端口需要重新确认的条数：别人机器上的 COM 号在本机大概率不存在，
   * 且没有 USB 身份可以对上。导入后这些连接带着「待确认」标记，
   * 用户得自己选一次端口才能连。
   */
  pendingPorts: number
}

export interface ConnImportResult {
  added: number
  updated: number
  skipped: number
  keysWritten: number
  /** 文件里格式不对、被丢弃的私钥数（这些连接会退回原私钥或不带私钥） */
  invalidKeys: number
  invalid: number
  /** 端口待确认的串口连接数（见 ConnImportPreview.pendingPorts） */
  pendingPorts: number
}

/** 连接凭据：独立于连接对象存储，密文落盘（safeStorage） */
export interface ConnectionSecret {
  connectionId: string
  password?: string
  passphrase?: string
}

/* ---------- 外部 SSH 客户端导入（ssh_config / MobaXterm / Xshell / SecureCRT / FinalShell） ---------- */

/** 外部配置来源；与 src/main/store/externalImport.ts 的解析器一一对应 */
export type ExternalImportSource =
  | 'ssh-config'
  | 'mobaxterm'
  | 'xshell'
  | 'securecrt'
  | 'finalshell'

/**
 * 导入预览。
 *
 * 刻意不带任何凭据字段：这几家的密码都是各自算法加密的（SecureCRT 的 Blowfish、
 * Xshell 的会话密钥），解析它们既不可靠也没必要 —— 导入只搬「连到哪、用什么身份」。
 */
export interface ExternalImportPreview {
  source: ExternalImportSource
  /** 解析出的 SSH 连接数 */
  count: number
  groups: Array<{ name: string; count: number }>
  /** 与本机现有连接重复的条数（名称+地址+端口+用户名） */
  duplicates: number
  /** 协议不是 SSH 被跳过的会话数（RDP / VNC / Telnet ...） */
  skippedNonSsh: number
  /** 字段缺失或格式坏掉、无法成条的会话数 */
  invalid: number
  /** 导入后需要自己补密码的连接数 */
  withoutPasswordCount: number
  /** 前几条连接名，供预览列表展示 */
  sampleNames: string[]
  /** 实际读取的配置文件数 */
  files: number
}

export interface ExternalImportResult {
  added: number
  updated: number
  skipped: number
  invalid: number
  skippedNonSsh: number
  files: number
}

/**
 * 连接过程中的细分阶段。
 *
 * 为什么需要它：原先只有 connecting / connected / disconnected 三态，
 * 用户在看到「连接中」时无法判断卡在哪一步 —— TCP 没通、认证被拒、还是跳板链在等。
 * 这三类问题的排查动作完全不同（查网络 / 查凭据 / 查跳板机），所以必须外露。
 *
 * 取值刻意保持粗粒度：细到「第几个跳板」对用户没有意义，反而让状态栏抖动。
 */
export type ConnPhase = 'tcp' | 'handshake' | 'auth' | 'jump' | 'shell'

export type ConnStatus =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error'


export interface ConnectionInput {
  id?: string
  name: string
  /** 连接类型；缺省 'ssh' */
  kind?: ConnKind
  /**
   * SSH 连接必填。串口连接传空串（见 Connection.host 的注释：
   * 这些字段保留必填形状，只对 kind='ssh' 有意义）。
   */
  host: string
  port: number
  username: string
  authType: AuthType
  password?: string
  privateKeyPath?: string
  passphrase?: string
  /** 串口参数（kind = 'serial'） */
  serial?: SerialConfig
  group: string
  tags: string[]
  color?: string
  remark?: string
  proxyJump?: string[]
  proxy?: ProxyConfig
  /** 老设备兼容算法（仅 kind = 'ssh' 有意义；串口忽略） */
  legacyAlgorithms?: boolean
  /** SSH Agent 转发（仅 kind = 'ssh' 有意义；串口忽略） */
  forwardAgent?: boolean
  /** SSH 延迟压缩（仅 kind = 'ssh' 有意义；串口忽略） */
  compression?: boolean
  /**
   * 「另存为新设备」时带上原连接 id：新记录落库后把原连接保险箱里的
   * password / passphrase / proxyPassword 复制一份过去。
   *
   * 没有这个字段的话，另存出来的新 id 在保险箱里是空的 —— 用户点了
   * 「另存为新设备并连接」，密码却丢了，第一次连接又要手输一遍。
   * 只对「新建记录」生效（同 id 更新本来就沿用原值），源 id 不存在时静默跳过。
   */
  reuseSecretFrom?: string
}

export interface TestConnectionInput {
  /** 编辑已保存连接时传入：未重新输入密码则复用保险箱中的凭据 */
  connectionId?: string
  host: string
  port: number
  username: string
  authType: AuthType
  password?: string
  privateKeyPath?: string
  passphrase?: string
  proxyJump?: string[]
  proxy?: ProxyConfig
  /** 老设备兼容算法（与连接上的同名字段一致） */
  legacyAlgorithms?: boolean
  /** SSH Agent 转发（与连接上的同名字段一致） */
  forwardAgent?: boolean
  /** SSH 延迟压缩（与连接上的同名字段一致） */
  compression?: boolean
}

export interface TestConnectionResult {
  ok: boolean
  error?: string
  durationMs: number
  /** 远端 banner */
  banner?: string
  /** 主机密钥指纹（SHA256） */
  fingerprint?: string
  /**
   * 主机指纹冲突详情：known = 本地记录里的，actual = 设备当前的。
   * 有值时渲染层可以直接给出「更新主机指纹」的入口。
   */
  hostKeyMismatch?: { known: string | null; actual: string }
}

/** 剪贴板 ssh 命令解析结果 */
export interface ParsedSshCommand {
  ok: boolean
  username?: string
  host?: string
  port?: number
  privateKeyPath?: string
}

export interface KnownHostInfo {
  host: string
  port: number
  fingerprint: string
  addedAt: number
}

/** 现场探测到的指纹（与已知记录对比用） */
export interface KnownHostProbe {
  host: string
  port: number
  fingerprint: string
}
