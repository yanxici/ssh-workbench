import type { TaskNotifyPrefs } from './common'

/* ------------------------------------------------------------------ *
 *  设置
 * ------------------------------------------------------------------ */

export type ThemeMode = 'dark' | 'light' | 'system'

/**
 * 配色主题（界面外壳 + 终端调色板联动）。
 * 与 ThemeMode 是两个正交维度：
 *   theme     决定明暗（dark / light / 跟随系统）
 *   colorTheme 在这套明暗之上换一整套配色
 * 每个配色主题都同时提供 dark 与 light 两套变量，因此任意组合都成立。
 */
export type ColorThemeId = 'vscode' | 'mono' | 'solarized' | 'dracula'

export interface TerminalPrefs {
  fontFamily: string
  fontSize: number
  lineHeight: number
  cursorStyle: 'block' | 'underline' | 'bar'
  cursorBlink: boolean
  scrollback: number
  /** 选中终端文本后自动复制到剪贴板 */
  copyOnSelect?: boolean
  /** 右键直接复制/粘贴（按住 Shift+右键 唤出完整菜单） */
  rightClickPaste?: boolean
  /** 拖文件进终端时的默认通道：sftp = 直传当前目录，trzsz = 走 trzsz 协议 */
  dropUploadMode?: 'sftp' | 'trzsz'
  /** 粘贴多行内容前弹确认框（单行从不弹）；undefined 视为开 */
  confirmMultilinePaste?: boolean
  /**
   * 本地终端默认 Shell。
   * 'auto' 或已探测到的 Shell ID；'auto' 表示使用系统探测的第一个 Shell。
   * 缺省视为 'auto'。
   */
  defaultShell?: string
  /**
   * 本地终端默认起始目录（绝对路径）。
   * 留空则走系统家目录（os.homedir()）。
   */
  defaultCwd?: string
  /** 是否在标题栏显示「选择 Shell」下拉按钮（缺省视为开） */
  showShellPicker?: boolean
}

/**
 * 终端输出高亮的一条规则。
 *
 * 为什么 pattern 存字符串而不是 RegExp：它要落进 settings.json。
 * 正则源串 + 标志分开存，编译时机由使用方决定（渲染层 compileRules），
 * 这样「写错的正则」可以在设置页就地报错，而不是加载设置时整份配置炸掉。
 *
 * 为什么只支持 #RRGGBB：xterm 的 IDecorationOptions.backgroundColor /
 * foregroundColor 只认这一种格式，喂 rgba() 会静默不上色。
 */
export interface HighlightRule {
  id: string
  name: string
  /** 正则源串（不含定界符） */
  pattern: string
  /** 正则标志，只允许 i / m / s / u 的子集（g、y 有状态，会残留 lastIndex） */
  flags?: string
  enabled: boolean
  /** 整行背景色 */
  background?: string
  /** 行内文字前景色（缺省保留终端原有配色） */
  foreground?: string
}

/**
 * 终端输出高亮的偏好。
 *
 * 缺省规则（两条内置规则）刻意**不**写在主进程的 DEFAULT_SETTINGS 里，
 * 而是由渲染层的 lib/highlight.ts 提供 —— 规则的默认值和渲染逻辑必须
 * 待在一起，否则两边各存一份必然漂移（本项目已经有过 FALLBACK 与
 * DEFAULT_SETTINGS 不一致的先例）。这里 undefined 就表示「用渲染层默认」。
 */
export interface OutputHighlightPrefs {
  enabled: boolean
  rules: HighlightRule[]
}

/** 界面语言。新增语言时同步 src/renderer/src/i18n/index.ts 的 DICTS。 */
export type UiLanguage = 'zh-CN' | 'en'

/** 列表密度。compact 保持现有行高，standard 只放大侧栏连接行与文件行。 */
export type UiDensity = 'compact' | 'standard'

export interface AppSettings {
  theme: ThemeMode
  /** 配色主题（缺省为 vscode，即浅色 VS Code 规范配色） */
  colorTheme?: ColorThemeId
  /**
   * 界面语言。
   *
   * 只覆盖**外壳文案**（设置面板、标题栏、对话框标题）。终端里的内容永远
   * 是远端程序的输出，与这里无关。缺省中文 —— 这个工具的主要使用场景是
   * 国内现场，默认英文才是意外行为。
   */
  language?: UiLanguage
  /** 界面列表密度（缺省 compact，保持现有口径） */
  uiDensity?: UiDensity
  terminal: TerminalPrefs
  /** 常用命令面板位置 */
  commandPanelPosition: 'right' | 'bottom' | 'floating'
  /** 是否执行前探测会话延迟 */
  latencyProbe: boolean
  /** 是否自动录制会话日志（终端输入输出，cast 格式） */
  autoLog: boolean
  /**
   * 是否同时写一份纯文本日志（.log）。
   *
   * cast 是给回放器用的，要按时间轴重放就得保留原始控制码 —— 于是它没法
   * 直接扔给 grep，也没法发到微信里让同事看。现场排查时想要的是后者。
   * 默认开：多写一份纯文本的成本只是磁盘，而"录了但读不了"的成本是白录。
   */
  logPlainText?: boolean
  /** 纯文本日志是否带墙上时间戳（默认开；关掉只影响 .log，cast 始终是相对秒） */
  logTimestamp?: boolean
  /** 危险命令关键词（命中即需要二次确认，即使命令未标记危险） */
  dangerPatterns: string[]
  /** 连接时忽略主机指纹首次记录（严格模式默认开启校验） */
  strictHostKey: boolean
  /** 快捷键映射（action -> 组合键），缺省项使用内置默认 */
  shortcuts?: ShortcutMap
  /** 手动新建的常用命令分组（含暂时没有命令的空分组） */
  commandGroups?: string[]
  /** 常用命令分组的显示顺序（分组名数组）；未列出的分组排在后面按名称排序 */
  commandGroupOrder?: string[]
  /** 手动新建的连接分组（含暂时没有连接的空分组） */
  connectionGroups?: string[]
  /** 连接分组的显示顺序（分组名数组）；未列出的分组排在后面按名称排序 */
  connectionGroupOrder?: string[]
  /** 连接分组色标：分组名 -> 十六进制颜色（侧栏分组头左侧色条） */
  connectionGroupColors?: Record<string, string>
  /** 连接分组折叠状态：分组名 -> 是否收起（缺省时由侧栏按分组长度决定） */
  connectionGroupCollapsed?: Record<string, boolean>
  /**
   * 断线自动重连。
   * 现场设备（充电桩/机器人）常因网络抖动断开，手动点重连很烦；
   * 关掉的话保持旧行为，只显示断线状态。
   */
  autoReconnect?: boolean
  /** 最多重试次数，用尽后停止并提示（默认 5） */
  autoReconnectMax?: number
  /** 三栏尺寸（拖拽分隔条后写入）；缺省用渲染层内置默认值，老配置无需迁移 */
  layout?: LayoutSizes
  /** 命令中心里收藏（置顶）的命令 id */
  pinnedCommandIds?: string[]
  /** 命令中心默认排序方式 */
  commandSort?: 'smart' | 'name' | 'recent' | 'frequent'
  /**
   * 会话恢复：记录退出时打开的连接ID列表，重启后自动恢复
   */
  restoreSessions?: boolean
  /** 上次退出时打开的连接ID列表 */
  lastOpenSessions?: Array<{ connectionId: string; connectionName: string }>
  /**
   * 侧栏文件面板是否跟随终端的 `cd`。
   *
   * 缺省（undefined）按开启处理：这是「终端里 cd 一下、侧栏就跳过去」的直觉行为，
   * 绝大多数人第一次用就期待它生效。不想被跟随的人（习惯在侧栏独立浏览）可以
   * 在文件面板头部一键关掉，也可以到设置里关。
   */
  filesFollowTerminalCwd?: boolean
  /**
   * 下载落点目录。
   *
   * 缺省（undefined）用系统「下载」文件夹。存下来是因为现场笔记本上
   * 「下载」往往在小容量系统盘，而客户资料得落在 D 盘或移动硬盘上 ——
   * 每次下载都手动选一遍目录，等于每次多点三次。
   * 目录失效（U 盘拔了）时主进程回退到系统下载目录，不会把下载弄失败。
   */
  downloadDir?: string
  /** 应用内自动更新的偏好（检查频率 / 自动下载 / 更新专用代理） */
  update?: UpdatePrefs
  /**
   * 用户选择「跳过」的版本号。
   *
   * 存版本号而不是布尔：跳过的只该是「那一个版本」，下次发新版还得提醒，
   * 否则等于永久关掉了更新提示。
   */
  updateSkippedVersion?: string
  /** 终端输出关键词高亮（缺省 undefined = 用渲染层内置的两条规则） */
  outputHighlight?: OutputHighlightPrefs
  /** 任务完成通知偏好（缺省由主进程 DEFAULT_SETTINGS 补齐） */
  taskNotify?: TaskNotifyPrefs
  /**
   * 分屏布局（按**连接 id**存，不是会话 id）。
   *
   * 只在 restoreSessions 打开时写/读。单格标签不写 —— 那种情况下什么都没变，
   * 存了反而让 lastOpenSessions 与它两处都要维护同一份信息。
   */
  splitLayout?: SplitLayoutMap
  /** 用户命名保存的多机分屏工作区 */
  workspaceSnapshots?: WorkspaceSnapshot[]
  /**
   * 外观外壳版本号。
   *
   * 每次外壳整体换代就 +1，用于把老配置一次性迁到新默认值 ——
   * 老配置里存的主题/配色/字体恰好等于旧默认值，单看值分不清是
   * 「用户主动选的」还是「装的时候写进去的」，只能靠版本号判定。
   */
  uiShellVersion?: number
  /**
   * 实验性开关（设计 token 灰度）。
   *
   * 为什么按「面板」而不是按「token 类别」分：验收标准是「各面板看起来统一」，
   * 按面板灰度才能逐个面板确认视觉；按类别分会让每个面板都处于半新半旧状态，
   * 反而更难看，也让「关掉谁能回到旧样子」这个问题失去答案。
   *
   * 为什么走 settings 而不是 URL 参数/localStorage：项目已有一条完整的
   * 持久化链路（settingsService + JsonStore + IpcResult），复用它不新增依赖，
   * 也能让用户跨会话保留选择。
   */
  experimental?: ExperimentalFlags
}

/** 实验性开关（缺省全部关闭 = 旧视觉） */
export interface ExperimentalFlags {
  /** 各面板的设计 token 灰度开关；true 表示该面板使用新 token */
  tokens?: Partial<Record<TokenPanel, boolean>>
  /**
   * 界面动效总开关（缺省视为开）。
   *
   * 为什么是一个总开关而不是按面板拆：
   *   拆细了没人会去逐个调，而每条 flag 都是长期维护成本（要覆盖、要写测试、要解释）。
   *   真正需要「完全不动」的场景只有两类 —— 老机器/远程桌面（帧率）和晕动症（生理），
   *   两者都是一刀切，不存在「卡片动、按钮不动」这种需求。
   *   系统级 prefers-reduced-motion 由渲染层折算成同一个开关，不另设 flag。
   */
  motion?: boolean
  /**
   * 液态玻璃外壳总开关（默认关闭）。
   *
   * 玻璃是高风险视觉改动，必须能一键回到旧观感：
   * 开启时往 html 挂 `.glass-on`，全部玻璃样式收敛在 `.glass-on` 之下；
   * 关闭即回到当前纯色实底观感，不留任何模糊残留。
   */
  glass?: boolean
  /**
   * 终端 Bento 超椭圆浮框（仅在 glass 开启时生效，缺省视为开）。
   * 关闭后终端恢复贴边满屏，四周顶栏/侧栏/浮层仍保持液态玻璃。
   */
  glassTerminalFrame?: boolean
  /**
   * 强制软件渲染（关闭 GPU 加速）。
   *
   * 由**自愈机制**自动写入：检测到 GPU 进程异常退出后，下一次启动直接走软件路径，
   * 避免同一台机器反复崩。也可以由用户在设置里手动打开（远程桌面/老显卡场景）。
   *
   * 为什么用「自我修复 + 持久化」而不是启动时探测：
   *   `app.disableHardwareAcceleration()` 必须在 whenReady 之前**同步**调用，
   *   而 `app.getGPUInfo()` 是异步的 —— 探测不到真实 GPU 状态。
   *   与其假装能预判，不如把「真实崩溃」当作信号，崩一次之后永久降级。
   */
  softwareRender?: boolean
  /**
   * 终端渲染后端。
   *
   * 为什么默认 DOM 而不是 WebGL：
   *   xterm 6.0.0 + @xterm/addon-webgl 0.19.0 在 Intel UHD / ANGLE D3D11 上
   *   把字形画得明显小于格子（实测同一行 `MWMWMWMW` 的墨迹宽度 WebGL 27~34px、
   *   DOM 31px，细笔 `i`/`l` 只剩 5~7px），视觉上就是「字距突然变宽、笔画变细」。
   *   格子（cell）尺寸两条路径完全一致，所以这不是字号/DPI/字体栈问题，
   *   而是图集栅格化后的字形尺寸回归 —— 只能靠换后端绕开。
   *   帧率收益远不如「看着正常」重要，因此默认 DOM，WebGL 作为可选加速。
   *
   * 取值：'dom'（默认）| 'webgl'（强制，失败仍回落）| 'auto'（先试 WebGL）
   */
  terminalRenderer?: TerminalRenderer
}

/** 终端渲染后端 */
export type TerminalRenderer = 'dom' | 'webgl' | 'auto'

/** 可独立灰度的面板 */
export type TokenPanel = 'terminal' | 'sftp' | 'connections' | 'commandPanel' | 'statusBar'

/**
 * 侧栏尺寸。每个值都是「用户显式拖动过」才会写入，
 * 缺省时渲染层用内置默认值。
 *
 * 只有 sidebar 一个键 —— 新外壳把连接/文件/命令/历史/日志/隧道收进同一个
 * 侧栏由活动栏切换，横向只剩这一个自由度。老配置里的 fileTree /
 * commandPanel / commandPanelHeight 会留在文件里（无害），但不再读取。
 */
export interface LayoutSizes {
  /** 右侧命令栏宽度（常用命令常驻在右侧，一行三个按钮） */
  commandRail?: number
  /** 左侧面板栏宽度 */
  sidebar?: number
}

/**
 * 自动更新的偏好。
 *
 * 为什么不复用 `ProxyConfig`：那个是「SSH 连接自己的代理」（socks5/http 到跳板），
 * 而更新包是主进程用 Electron net 去拉的，走的完全是另一条链路 ——
 * 国内直连 GitHub 基本拉不动，必须让用户能单独给更新配一个 HTTP 代理。
 */
export interface UpdatePrefs {
  /** 启动后自动检查更新（默认开） */
  autoCheck?: boolean
  /** 检查到更新时自动开始下载（默认关：现场网络贵，让用户自己点） */
  autoDownload?: boolean
  /**
   * 更新专用代理，形如 http://127.0.0.1:7897。
   * 留空则跟随系统代理（Windows 的「Internet 选项」设置）。
   */
  proxyUrl?: string
  /**
   * 更新通道 / 镜像源。
   *
   * 留空或 `'auto'` = 自动（未配代理时优先 Gitee 国内源，不通依次回退
   * GitHub 官方与公共加速站；配了代理时优先 GitHub 官方以享差量更新）。
   * 也可显式指定 `'gitee'`、`'github'`、镜像前缀（如 `https://gh-proxy.com`）
   * 或完整的 `…/releases/latest/download` 内网镜像地址。
   */
  mirror?: string
}

/** 可自定义的快捷键动作 */
export type ShortcutAction =
  | 'newConnection'
  | 'settings'
  | 'togglePanel'
  | 'toggleCommandRail'
  | 'toggleZen'
  | 'nextTab'
  | 'closeTab'
  | 'newTerminal'
  | 'terminalSearch'
  | 'terminalCopy'
  | 'terminalPaste'
  | 'commandCenter'
  | 'paneLeft'
  | 'paneRight'
  | 'paneUp'
  | 'paneDown'

export type ShortcutMap = Partial<Record<ShortcutAction, string>>

/* ------------------------------------------------------------------ *
 *  分屏
 * ------------------------------------------------------------------ */

/**
 * 落盘用的分屏树。
 *
 * 字段名压缩成单字母是因为这棵树会按连接重复存进 settings.json，
 * 每多一个键就多一份冗余（一棵 4 格树 = 7 个节点）。
 *
 * 叶子里存 **connectionId** 而不是 sessionId：sessionId 是每次启动新生成的
 * uid()，存它下次启动一个都对不上。恢复时把 connectionId 换成「这次启动
 * 新建的会话」—— 由于分屏只在同一连接内，顺序是确定的。
 */
export type PersistedPane =
  | { t: 'l'; c: string }
  | { t: 's'; d: 'row' | 'col'; r: number; k: [PersistedPane, PersistedPane] }

/** connectionId -> 该连接的标签分屏树 */
export type SplitLayoutMap = Record<string, PersistedPane>

/** 工作区快照：只存连接 id 与分屏树，不存任何凭据。 */
export interface WorkspaceSnapshot {
  id: string
  name: string
  connectionIds: string[]
  splitLayout: SplitLayoutMap
  createdAt: number
}

export interface ExportHighlightRulesResult {
  canceled: boolean
  count: number
  path?: string
}

export interface ImportHighlightRulesResult {
  canceled: boolean
  data?: unknown
  path?: string
}
