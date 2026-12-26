import type {
  AuthType,
  ConnKind,
  Connection,
  ConnectionInput,
  SerialCharset,
  SerialDataBits,
  SerialFlowControl,
  SerialNewline,
  SerialParity,
  SerialStopBits
} from '@shared/types'
import { DEFAULT_GROUP } from '@/stores/connection/groupPrefs'

export interface FormState {
  /**
   * 连接类型。SSH 与串口共用同一条 Connection 记录（见 types.ts 里的
   * 说明），编辑器按这个字段切换表单分支：串口不显示主机/端口/用户名/
   * 认证/代理这些 SSH 专属字段，它们会以空串落库。
   */
  kind: ConnKind
  name: string
  host: string
  port: string
  username: string
  authType: AuthType
  password: string
  privateKeyPath: string
  passphrase: string
  group: string
  tags: string
  color: string
  remark: string
  /** 代理类型：none = 直连；socks5 / http = 经代理建连 */
  proxyType: 'none' | 'socks5' | 'http'
  proxyHost: string
  proxyPort: string
  proxyUsername: string
  proxyPassword: string
  /**
   * 兼容老旧设备算法（P0-1）。默认关：它会把 3des-cbc / group1-sha1 这类
   * 已废弃算法追加到候选列表末尾，只有对端不支持现代算法时才会真正用上。
   * 串口连接没有这个概念，保存时恒为 undefined。
   */
  legacyAlgorithms: boolean
  /** 启用 SSH Agent 转发（默认关闭，仅建议在可信主机开启） */
  forwardAgent: boolean
  /** 启用 OpenSSH 延迟压缩 zlib@openssh.com（默认关闭） */
  compression: boolean

  /* ---------------- 串口参数 ---------------- */

  /** 端口路径：Windows 是 COM3，Linux 是 /dev/ttyUSB0 */
  serialPath: string
  /** 波特率存字符串：输入过程中会出现空串，Number('') 是 0，不能直接存 number */
  serialBaud: string
  serialDataBits: SerialDataBits
  serialStopBits: SerialStopBits
  serialParity: SerialParity
  serialFlow: SerialFlowControl
  serialCharset: SerialCharset
  serialNewline: SerialNewline
  /** 打开端口时拉 DTR 复位设备（默认关，见 types.ts 里的事故说明） */
  serialAutoReset: boolean
  /**
   * 逐字符发送间隔（毫秒）与换行后间隔，存字符串。
   *
   * 和波特率同理：输入过程中会出现空串，Number('') 是 0 而不是 NaN，
   * 直接存 number 会让「删空再输入」变得不可能（值被立刻钉成 0）。
   */
  serialCharDelay: string
  serialLineDelay: string
  /**
   * 选中端口时记下的 USB 身份，保存时一并落库。
   *
   * 它的用途不是"显示"，而是热插拔后把连接找回同一台设备：COM 号会漂，
   * 插到别的 USB 口也可能是另一个号。三级退化见 serialResolve.ts。
   */
  serialSn: string
  serialPnp: string
}

export type SetField = <K extends keyof FormState>(key: K, value: FormState[K]) => void

export const EMPTY: FormState = {
  kind: 'ssh',
  name: '',
  host: '',
  port: '22',
  username: 'root',
  authType: 'password',
  password: '',
  privateKeyPath: '',
  passphrase: '',
  group: DEFAULT_GROUP,
  tags: '',
  color: '',
  remark: '',
  proxyType: 'none',
  proxyHost: '',
  proxyPort: '1080',
  proxyUsername: '',
  proxyPassword: '',
  legacyAlgorithms: false,
  forwardAgent: false,
  compression: false,
  serialPath: '',
  serialBaud: '115200',
  serialDataBits: 8,
  serialStopBits: 1,
  serialParity: 'none',
  serialFlow: 'none',
  serialCharset: 'utf-8',
  serialNewline: 'cr',
  serialAutoReset: false,
  serialCharDelay: '0',
  serialLineDelay: '0',
  serialSn: '',
  serialPnp: ''
}

/** 编辑已有连接：密码类字段一律留空（留空 = 保持已保存的凭据不变） */
export function formFromConnection(initial: Connection): FormState {
  return {
    kind: initial.kind ?? 'ssh',
    name: initial.name,
    host: initial.host,
    port: String(initial.port),
    username: initial.username,
    authType: initial.authType,
    password: '',
    privateKeyPath: initial.privateKeyPath ?? '',
    passphrase: '',
    group: initial.group,
    tags: initial.tags.join(', '),
    color: initial.color ?? '',
    remark: initial.remark ?? '',
    proxyType: initial.proxy?.type ?? 'none',
    proxyHost: initial.proxy?.host ?? '',
    proxyPort: initial.proxy?.port !== undefined ? String(initial.proxy.port) : '1080',
    proxyUsername: initial.proxy?.username ?? '',
    proxyPassword: '',
    // 老 JSON 里没有这个字段，Boolean(undefined) 即 false，不必补默认值
    legacyAlgorithms: Boolean(initial.legacyAlgorithms),
    forwardAgent: Boolean(initial.forwardAgent),
    compression: Boolean(initial.compression),
    serialPath: initial.serial?.path ?? '',
    serialBaud: initial.serial ? String(initial.serial.baudRate) : EMPTY.serialBaud,
    serialDataBits: initial.serial?.dataBits ?? EMPTY.serialDataBits,
    serialStopBits: initial.serial?.stopBits ?? EMPTY.serialStopBits,
    serialParity: initial.serial?.parity ?? EMPTY.serialParity,
    serialFlow: initial.serial?.flowControl ?? EMPTY.serialFlow,
    serialCharset: initial.serial?.charset ?? EMPTY.serialCharset,
    serialNewline: initial.serial?.newline ?? EMPTY.serialNewline,
    serialAutoReset: initial.serial?.autoReset ?? false,
    serialCharDelay: String(initial.serial?.charDelayMs ?? 0),
    serialLineDelay: String(initial.serial?.lineDelayMs ?? 0),
    serialSn: initial.serial?.usbSerialNumber ?? '',
    serialPnp: initial.serial?.usbPnpId ?? ''
  }
}

/** 新建连接：可带预设（剪贴板识别的 ssh 命令、右键「在此分组新建」等） */
export function formFromPreset(preset?: Partial<ConnectionInput>): FormState {
  return {
    ...EMPTY,
    // 预设类型：欢迎页「新建串口」直接把编辑器开到串口页签，省掉用户切 Tab
    kind: preset?.kind ?? EMPTY.kind,
    name: preset?.name ?? '',
    host: preset?.host ?? '',
    port: preset?.port !== undefined ? String(preset.port) : EMPTY.port,
    username: preset?.username ?? EMPTY.username,
    authType: preset?.authType ?? EMPTY.authType,
    privateKeyPath: preset?.privateKeyPath ?? '',
    group: preset?.group ?? EMPTY.group
  }
}
