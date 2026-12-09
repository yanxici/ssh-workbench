// 设置扩展：快捷键 / 终端外观 / 文件传输 / 软件更新 词典分片
// 从 settings.ts 拆出以满足单文件 ≤ 20 KB 门禁，由 settings.ts 按原顺序合并重导出

export const zhSettingsExtUpdate = {
  'settings.ext.shortcuts.introBeforeEsc': '点击右侧键位进入录制，按下新组合键即保存；',
  'settings.ext.shortcuts.introBetween': ' 取消、',
  'settings.ext.shortcuts.introAfterBackspace': ' 清除该项。',
  'settings.ext.shortcuts.conflictsFound': '检测到 {count} 个快捷键冲突：',
  'settings.ext.shortcuts.assignedTo': ' 被分配给：',
  'settings.ext.shortcuts.listSep': '、',
  'settings.ext.shortcuts.resetConflictsTitle':
    '把上面这些冲突项全部恢复默认（不影响其它已自定义的键）',
  'settings.ext.shortcuts.resetAll': '全部恢复默认',
  'settings.ext.shortcuts.defaultBadge': '使用默认值',
  'settings.ext.shortcuts.resetOneTitle': '恢复默认：{combo}',
  'settings.ext.shortcuts.pressKey': '按下键…',
  'settings.ext.shortcuts.terminalTip':
    '提示：终端内「搜索 / 复制 / 粘贴」的组合键（Ctrl+F / Ctrl+C / Ctrl+V）在此配置后，在终端聚焦时同样生效；避免与系统/浏览器快捷键冲突。',
  'settings.ext.shortcuts.conflictModalTitle': '快捷键冲突',
  'settings.ext.shortcuts.conflictUsedBefore': '快捷键 ',
  'settings.ext.shortcuts.conflictUsedAfter': ' 已被「{conflict}」使用。',
  'settings.ext.shortcuts.conflictModalHint':
    '继续保存将覆盖原有快捷键，建议选择不同的组合键避免冲突。',
  'settings.ext.shortcuts.cancel': '取消',
  'settings.ext.shortcuts.forceSave': '强制保存',

  'settings.ext.terminal.fontSize': '字号',
  'settings.ext.terminal.lineHeight': '行高',
  'settings.ext.terminal.cursorStyle': '光标样式',
  'settings.ext.terminal.cursorBlock': '方块',
  'settings.ext.terminal.cursorUnderline': '下划线',
  'settings.ext.terminal.cursorBar': '竖线',
  'settings.ext.terminal.cursorBlink': '光标闪烁',
  'settings.ext.terminal.scrollback': '回滚缓冲行数',
  'settings.ext.terminal.scrollbackHint': '终端可向上滚动的历史行数',

  'settings.ext.transfer.pickError': '选择下载目录失败',
  'settings.ext.transfer.changed': '下载目录已更改',
  'settings.ext.transfer.label': '默认下载目录',
  'settings.ext.transfer.customHint': '自定义：{dir}',
  'settings.ext.transfer.defaultHint': '未设置时用系统「下载」文件夹；侧栏「传输」页里也能直接改',
  'settings.ext.transfer.loading': '读取中…',
  'settings.ext.transfer.choose': '选择',
  'settings.ext.transfer.reset': '恢复默认',

  'settings.ext.update.download': '下载更新',
  'settings.ext.update.install': '重启并安装',
  'settings.ext.update.checking': '检查中…',
  'settings.ext.update.checkNow': '立即检查',
  'settings.ext.update.openRelease': '打开发布页',
  'settings.ext.update.autoCheck': '启动时自动检查',
  'settings.ext.update.autoCheckHint':
    '启动几秒后静默查一次（只读几 KB 的版本文件），有新版会在标题栏亮出「更新」',
  'settings.ext.update.autoDownload': '自动下载安装包',
  'settings.ext.update.autoDownloadHint':
    '默认关闭。现场网络按流量计费，几十兆的包在下之前应该由你点头',
  'settings.ext.update.proxyLabel': '更新专用代理',
  'settings.ext.update.proxyPlaceholder': 'http://127.0.0.1:7897（留空跟随系统代理）',
  'settings.ext.update.proxyHint':
    '只影响更新包的下载，不影响 SSH 连接。国内直连 GitHub 常拉不动，填上本地代理能明显提速；改完对下一次检查即生效。',
  'settings.ext.update.mirrorLabel': '更新源',
  'settings.ext.update.mirrorPlaceholder':
    '留空 = 官方 GitHub（可填镜像前缀，如 https://ghfast.top）',
  'settings.ext.update.mirrorOfficial': '官方',
  'settings.ext.update.mirrorHintBefore':
    '只影响更新包从哪台服务器拉。国内直连 GitHub 的 release 常被限速，换成镜像前缀即可；填完整 ',
  'settings.ext.update.mirrorHintAfter': ' 也行（内网自建镜像）。换源后需重新检查一次。',
  'settings.ext.update.currentVersion': '当前版本 v{version}',
  'settings.ext.update.latestVersion': ' ｜ 发布源最新 v{version}',
  'settings.ext.update.statusIdle': '尚未检查更新',
  'settings.ext.update.statusChecking': '正在检查更新…',
  'settings.ext.update.statusAvailable': '发现新版本 v{version}',
  'settings.ext.update.statusDownloading': '正在下载 v{version}…',
  'settings.ext.update.statusDownloaded': 'v{version} 已下载，重启即可完成更新',
  'settings.ext.update.statusError': '检查更新失败',
  'settings.ext.update.statusLatest': '已是最新版本 v{version}'
} as const

export const enSettingsExtUpdate: Record<keyof typeof zhSettingsExtUpdate, string> = {
  'settings.ext.shortcuts.introBeforeEsc':
    'Click a key combo to record, press the new shortcut to save; ',
  'settings.ext.shortcuts.introBetween': ' cancels, ',
  'settings.ext.shortcuts.introAfterBackspace': ' clears.',
  'settings.ext.shortcuts.conflictsFound': '{count} shortcut conflict(s) detected:',
  'settings.ext.shortcuts.assignedTo': ' assigned to: ',
  'settings.ext.shortcuts.listSep': ', ',
  'settings.ext.shortcuts.resetConflictsTitle':
    'Reset conflicting shortcuts to defaults (others stay unchanged)',
  'settings.ext.shortcuts.resetAll': 'Reset conflicts',
  'settings.ext.shortcuts.defaultBadge': 'Default',
  'settings.ext.shortcuts.resetOneTitle': 'Reset to default: {combo}',
  'settings.ext.shortcuts.pressKey': 'Press keys…',
  'settings.ext.shortcuts.terminalTip':
    'Tip: Terminal shortcuts (Search / Copy / Paste) apply when the terminal is focused.',
  'settings.ext.shortcuts.conflictModalTitle': 'Shortcut conflict',
  'settings.ext.shortcuts.conflictUsedBefore': 'Shortcut ',
  'settings.ext.shortcuts.conflictUsedAfter': ' is already used by "{conflict}".',
  'settings.ext.shortcuts.conflictModalHint':
    'Saving will override the previous binding; consider picking another combo.',
  'settings.ext.shortcuts.cancel': 'Cancel',
  'settings.ext.shortcuts.forceSave': 'Save anyway',

  'settings.ext.terminal.fontSize': 'Font size',
  'settings.ext.terminal.lineHeight': 'Line height',
  'settings.ext.terminal.cursorStyle': 'Cursor style',
  'settings.ext.terminal.cursorBlock': 'Block',
  'settings.ext.terminal.cursorUnderline': 'Underline',
  'settings.ext.terminal.cursorBar': 'Bar',
  'settings.ext.terminal.cursorBlink': 'Cursor blink',
  'settings.ext.terminal.scrollback': 'Scrollback lines',
  'settings.ext.terminal.scrollbackHint': 'Maximum history lines kept in terminal buffer',

  'settings.ext.transfer.pickError': 'Failed to select download folder',
  'settings.ext.transfer.changed': 'Download folder updated',
  'settings.ext.transfer.label': 'Default download folder',
  'settings.ext.transfer.customHint': 'Custom: {dir}',
  'settings.ext.transfer.defaultHint':
    'Uses OS Downloads folder when unset; also changeable from Transfers',
  'settings.ext.transfer.loading': 'Loading…',
  'settings.ext.transfer.choose': 'Choose',
  'settings.ext.transfer.reset': 'Reset',

  'settings.ext.update.download': 'Download update',
  'settings.ext.update.install': 'Restart & install',
  'settings.ext.update.checking': 'Checking…',
  'settings.ext.update.checkNow': 'Check now',
  'settings.ext.update.openRelease': 'Release notes',
  'settings.ext.update.autoCheck': 'Check on startup',
  'settings.ext.update.autoCheckHint':
    'Silently check a few seconds after launch; shows an Update chip in the title bar',
  'settings.ext.update.autoDownload': 'Auto-download updates',
  'settings.ext.update.autoDownloadHint': 'Off by default to avoid unexpected metered downloads',
  'settings.ext.update.proxyLabel': 'Update proxy',
  'settings.ext.update.proxyPlaceholder':
    'http://127.0.0.1:7897 (leave empty for system proxy)',
  'settings.ext.update.proxyHint':
    'Applies only to update downloads, never SSH connections. Takes effect on next check.',
  'settings.ext.update.mirrorLabel': 'Update mirror',
  'settings.ext.update.mirrorPlaceholder':
    'Empty = official GitHub (or mirror prefix e.g. https://ghfast.top)',
  'settings.ext.update.mirrorOfficial': 'Official',
  'settings.ext.update.mirrorHintBefore':
    'Controls where update packages are fetched from. You may also enter a full ',
  'settings.ext.update.mirrorHintAfter': ' URL for self-hosted mirrors. Re-check after changing.',
  'settings.ext.update.currentVersion': 'Current v{version}',
  'settings.ext.update.latestVersion': ' | Latest v{version}',
  'settings.ext.update.statusIdle': 'Not checked yet',
  'settings.ext.update.statusChecking': 'Checking for updates…',
  'settings.ext.update.statusAvailable': 'New version v{version} available',
  'settings.ext.update.statusDownloading': 'Downloading v{version}…',
  'settings.ext.update.statusDownloaded': 'v{version} downloaded — restart to apply',
  'settings.ext.update.statusError': 'Update check failed',
  'settings.ext.update.statusLatest': 'Up to date (v{version})'
}
