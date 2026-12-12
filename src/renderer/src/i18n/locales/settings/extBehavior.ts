// 设置扩展：语言 / 分组折叠 / 外观 / 行为 / 危险命令 / 错误日志 / 实验性 词典分片
// 从 settings.ts 拆出以满足单文件 ≤ 20 KB 门禁，由 settings.ts 按原顺序合并重导出

export const zhSettingsExtBehavior = {
  'settings.ext.lang.zh': '中文',

  'settings.ext.section.collapse': '收起该分组',
  'settings.ext.section.expand': '展开该分组',

  'settings.ext.appearance.dark': '暗色',
  'settings.ext.appearance.light': '亮色',
  'settings.ext.appearance.system': '跟随系统',
  'settings.ext.appearance.colorThemeAria': '配色主题 {name}',
  'settings.ext.appearance.theme': '主题',
  'settings.ext.appearance.themeHint': '浅色为默认，跟随系统会实时响应系统深浅色',
  'settings.ext.appearance.colorTheme': '配色主题',
  'settings.ext.appearance.colorThemeLinkHint': '· 界面与终端配色联动',
  'settings.ext.appearance.density': '列表密度',
  'settings.ext.appearance.densityHint': '标准密度会加高侧栏连接行与文件行',
  'settings.ext.appearance.densityCompact': '紧凑',
  'settings.ext.appearance.densityStandard': '标准',

  'settings.ext.behavior.latencyProbe': '延迟探测',
  'settings.ext.behavior.latencyProbeHint': '每 5 秒向设备发送一次轻量探测，用于状态栏延迟显示',
  'settings.ext.behavior.autoLog': '自动记录会话日志',
  'settings.ext.behavior.autoLogHint':
    '连接后的终端输入输出自动录制为 cast 文件（单会话上限 50MB），可在侧栏「日志」中回放与导出',
  'settings.ext.behavior.logPlainText': '同时写纯文本日志',
  'settings.ext.behavior.logPlainTextHint':
    '除 cast 回放文件外，再写一份剥掉控制码的 .log，可直接 grep 或发给同事（同一次录制共用一个 50MB 上限）',
  'settings.ext.behavior.logTimestamp': '纯文本带时间戳',
  'settings.ext.behavior.logTimestampHint':
    '每行前缀墙上时间 HH:MM:SS.mmm，便于与设备日志、抓包对表；关掉则只有终端内容',
  'settings.ext.behavior.autoReconnect': '断线自动重连',
  'settings.ext.behavior.autoReconnectHint':
    '网络抖动断开后在后台按 1/2/4/8/16 秒退避重试，标签上显示进度；用户主动关闭标签则不重连',
  'settings.ext.behavior.autoReconnectMax': '最多重试次数',
  'settings.ext.behavior.autoReconnectMaxHint': '用尽后停止并提示，可手动重连（1~20 次）',
  'settings.ext.behavior.followCwd': '跟随终端目录',
  'settings.ext.behavior.followCwdHint':
    '在终端里 cd 到某个目录时，侧栏「文件」面板自动跳到该位置；面板标题栏的链状图标也能一键开关',
  'settings.ext.behavior.strictHostKey': '严格主机指纹校验',
  'settings.ext.behavior.strictHostKeyHint':
    '首次连接记录指纹；指纹变化（如重装系统/换固件）时拒绝连接并告警',
  'settings.ext.behavior.restoreSessions': '会话恢复',
  'settings.ext.behavior.restoreSessionsHint': '启动时自动恢复上次退出时打开的连接（最多 10 个）',

  'settings.ext.danger.desc':
    '每行一个关键词；任何命令文本命中这些关键词都会触发二次确认（与命令自身的危险标记相互独立）。',
  'settings.ext.danger.active': '当前生效',
  'settings.ext.danger.countHint': '{count} 条关键词',

  'settings.ext.errorLog.copySource': '来源：{source}',
  'settings.ext.errorLog.copyTitle': '标题：{title}',
  'settings.ext.errorLog.copyDetail': '详情：{detail}',
  'settings.ext.errorLog.copyFailed': '复制失败，请手动选择文本',
  'settings.ext.errorLog.copied': '已复制到剪贴板',
  'settings.ext.errorLog.searchPlaceholder': '搜索标题 / 来源 / 详情…',
  'settings.ext.errorLog.clearInput': '清空',
  'settings.ext.errorLog.refresh': '刷新',
  'settings.ext.errorLog.exportTitle': '导出为文本文件',
  'settings.ext.errorLog.exportFailed': '导出失败',
  'settings.ext.errorLog.exported': '已导出错误日志',
  'settings.ext.errorLog.clearAllTitle': '清空全部错误日志',
  'settings.ext.errorLog.clearFailed': '清空失败',
  'settings.ext.errorLog.cleared': '已清空错误日志',
  'settings.ext.errorLog.empty': '暂无错误记录。出现异常时这里会自动收集，可直接导出反馈。',
  'settings.ext.errorLog.summary': '{types} 类 / 累计 {total} 次',
  'settings.ext.errorLog.filtered': '（已按「{keyword}」筛选）',
  'settings.ext.errorLog.toggleDetail': '点击展开/收起详情',
  'settings.ext.errorLog.copyOne': '复制这条',
  'settings.ext.errorLog.deleteOne': '删除这条',

  'settings.ext.exp.sftp': '文件面板（SFTP / 本地双栏）',
  'settings.ext.exp.sftpHint': '行高 28px → 24px，内距统一到 4px',
  'settings.ext.exp.connections': '连接列表',
  'settings.ext.exp.connectionsHint': '行高 36px → 24px，与文件行对齐',
  'settings.ext.exp.commandPanel': '命令面板',
  'settings.ext.exp.commandPanelHint': '卡片与分组的间距、圆角收敛',
  'settings.ext.exp.terminal': '终端',
  'settings.ext.exp.terminalHint': '终端容器边距与面板外壳对齐',
  'settings.ext.exp.statusBar': '状态栏',
  'settings.ext.exp.statusBarHint': '高度改用 --size-statusbar，与浮动层定位统一',
  'settings.ext.exp.motion': '界面动效',
  'settings.ext.exp.motionHint':
    '卡片悬停抬升、按钮按下回弹、折叠箭头旋转。关闭后过渡与动画立即停用；系统开启「减少动态效果」时同样会关闭',
  'settings.ext.exp.glass': '液态玻璃外壳',
  'settings.ext.exp.glassHint':
    '为外壳 chrome、卡片与浮层启用半透明毛玻璃与超椭圆圆角（终端与编辑器始终保持实色）；关闭即一键回到旧观感',
  'settings.ext.exp.glassTerminalFrame': '终端 Bento 浮框',
  'settings.ext.exp.glassTerminalFrameHint':
    '开启液态玻璃时，给终端舞台留出柔和边距与超椭圆圆角边框（画布内仍保持实色无模糊）；关闭后终端恢复贴边满屏',
  'settings.ext.exp.renderer': '终端渲染后端',
  'settings.ext.exp.rendererHint':
    'DOM 为默认（字形与旧版一致）。WebGL / 自动更省 CPU，挂载前会自检字形并在不成立时回落 DOM；在 DOM 与 WebGL/自动之间切换需重启应用以启停 GPU 硬件加速',
  'settings.ext.exp.rendererAuto': '自动',
  'settings.ext.exp.softwareRender': '强制软件渲染（关闭 GPU 加速）',
  'settings.ext.exp.softwareRenderHint':
    '终端将回落到 DOM 渲染。GPU 进程崩溃后本项会自动被打开，下次启动生效',
  'settings.ext.exp.resetTokens': '一键回到旧视觉',
  'settings.ext.exp.resetTokensHint': '关闭全部面板的 token 开关',
  'settings.ext.exp.disableAll': '全部关闭'
} as const

export const enSettingsExtBehavior: Record<keyof typeof zhSettingsExtBehavior, string> = {
  'settings.ext.lang.zh': '中文',

  'settings.ext.section.collapse': 'Collapse section',
  'settings.ext.section.expand': 'Expand section',

  'settings.ext.appearance.dark': 'Dark',
  'settings.ext.appearance.light': 'Light',
  'settings.ext.appearance.system': 'System',
  'settings.ext.appearance.colorThemeAria': 'Color theme {name}',
  'settings.ext.appearance.theme': 'Theme',
  'settings.ext.appearance.themeHint': 'Light by default; System follows OS dark/light mode',
  'settings.ext.appearance.colorTheme': 'Color theme',
  'settings.ext.appearance.colorThemeLinkHint': '· Synced across UI and terminal',
  'settings.ext.appearance.density': 'List density',
  'settings.ext.appearance.densityHint': 'Standard increases sidebar connection and file row heights',
  'settings.ext.appearance.densityCompact': 'Compact',
  'settings.ext.appearance.densityStandard': 'Standard',

  'settings.ext.behavior.latencyProbe': 'Latency probe',
  'settings.ext.behavior.latencyProbeHint':
    'Send a lightweight probe every 5s to display latency in the status bar',
  'settings.ext.behavior.autoLog': 'Auto-record session log',
  'settings.ext.behavior.autoLogHint':
    'Record terminal I/O as .cast files (up to 50MB per session) for replay & export in Session Logs',
  'settings.ext.behavior.logPlainText': 'Also write plain-text log',
  'settings.ext.behavior.logPlainTextHint':
    'Also write a stripped .log alongside .cast for grepping or sharing (shares the 50MB limit)',
  'settings.ext.behavior.logTimestamp': 'Include timestamps in plain log',
  'settings.ext.behavior.logTimestampHint':
    'Prefix each line with wall-clock HH:MM:SS.mmm for log correlation',
  'settings.ext.behavior.autoReconnect': 'Auto-reconnect on disconnect',
  'settings.ext.behavior.autoReconnectHint':
    'Retry in background with 1/2/4/8/16s backoff on drop; skipped if closed manually',
  'settings.ext.behavior.autoReconnectMax': 'Max retries',
  'settings.ext.behavior.autoReconnectMaxHint': 'Stop and notify after limit is reached (1–20)',
  'settings.ext.behavior.followCwd': 'Follow terminal directory',
  'settings.ext.behavior.followCwdHint':
    'Sync sidebar Files view when you cd in terminal; toggleable via the link icon',
  'settings.ext.behavior.strictHostKey': 'Strict host key checking',
  'settings.ext.behavior.strictHostKeyHint':
    'Trust on first use; reject and warn if host fingerprint changes',
  'settings.ext.behavior.restoreSessions': 'Restore sessions',
  'settings.ext.behavior.restoreSessionsHint':
    'Reopen connections that were active on exit (up to 10)',

  'settings.ext.danger.desc':
    'One keyword per line; any command matching these keywords triggers confirmation (independent of per-command danger flags).',
  'settings.ext.danger.active': 'Active patterns',
  'settings.ext.danger.countHint': '{count} keyword(s)',

  'settings.ext.errorLog.copySource': 'Source: {source}',
  'settings.ext.errorLog.copyTitle': 'Title: {title}',
  'settings.ext.errorLog.copyDetail': 'Detail: {detail}',
  'settings.ext.errorLog.copyFailed': 'Copy failed — please select text manually',
  'settings.ext.errorLog.copied': 'Copied to clipboard',
  'settings.ext.errorLog.searchPlaceholder': 'Search title / source / detail…',
  'settings.ext.errorLog.clearInput': 'Clear',
  'settings.ext.errorLog.refresh': 'Refresh',
  'settings.ext.errorLog.exportTitle': 'Export as text file',
  'settings.ext.errorLog.exportFailed': 'Export failed',
  'settings.ext.errorLog.exported': 'Error log exported',
  'settings.ext.errorLog.clearAllTitle': 'Clear all error logs',
  'settings.ext.errorLog.clearFailed': 'Failed to clear',
  'settings.ext.errorLog.cleared': 'Error log cleared',
  'settings.ext.errorLog.empty':
    'No error entries yet. Runtime exceptions are collected here automatically.',
  'settings.ext.errorLog.summary': '{types} type(s) / {total} total',
  'settings.ext.errorLog.filtered': ' (filtered by "{keyword}")',
  'settings.ext.errorLog.toggleDetail': 'Click to expand/collapse details',
  'settings.ext.errorLog.copyOne': 'Copy entry',
  'settings.ext.errorLog.deleteOne': 'Delete entry',

  'settings.ext.exp.sftp': 'Files panel (SFTP / Local dual pane)',
  'settings.ext.exp.sftpHint': 'Row height 28px → 24px, unified 4px padding',
  'settings.ext.exp.connections': 'Connections list',
  'settings.ext.exp.connectionsHint': 'Row height 36px → 24px, aligned with file rows',
  'settings.ext.exp.commandPanel': 'Command panel',
  'settings.ext.exp.commandPanelHint': 'Refined card and group spacing & radius',
  'settings.ext.exp.terminal': 'Terminal',
  'settings.ext.exp.terminalHint': 'Align terminal container inset with shell',
  'settings.ext.exp.statusBar': 'Status bar',
  'settings.ext.exp.statusBarHint': 'Use --size-statusbar height, aligned with overlays',
  'settings.ext.exp.motion': 'UI motion',
  'settings.ext.exp.motionHint':
    'Card lift, button press, chevron rotation. Disabled immediately when off or OS prefers-reduced-motion',
  'settings.ext.exp.glass': 'Liquid Glass shell',
  'settings.ext.exp.glassHint':
    'Translucent glass and squircle corners for chrome, cards and overlays (terminal and editor always stay opaque); turn off to revert immediately',
  'settings.ext.exp.glassTerminalFrame': 'Terminal Bento frame',
  'settings.ext.exp.glassTerminalFrameHint':
    'Frame the terminal stage with soft margin and squircle border when Liquid Glass is on (canvas stays opaque with zero blur); turn off for edge-to-edge terminal',
  'settings.ext.exp.renderer': 'Terminal renderer',
  'settings.ext.exp.rendererHint':
    'DOM is default. WebGL / Auto reduces CPU usage and falls back to DOM if glyph check fails; switching between DOM and WebGL/Auto requires a restart to toggle GPU hardware acceleration',
  'settings.ext.exp.rendererAuto': 'Auto',
  'settings.ext.exp.softwareRender': 'Force software rendering (disable GPU)',
  'settings.ext.exp.softwareRenderHint':
    'Terminal falls back to DOM. Enabled automatically after GPU crash; takes effect on restart',
  'settings.ext.exp.resetTokens': 'Revert all visual tokens',
  'settings.ext.exp.resetTokensHint': 'Turn off token flags for all panels',
  'settings.ext.exp.disableAll': 'Disable all'
}
