// HistoryPanel / LogPlayerDialog / PanelSkeleton / SessionLogsPanel / BundleDialog 词典分片
// 从 panels.ts 拆出以满足单文件 ≤ 20 KB 门禁，由 panels.ts 按原顺序合并重导出

export const zhPanelsHistory = {
  // HistoryPanel
  'panel.history.rerunName': '历史命令',
  'panel.history.favoriteDesc': '来自 {name} 的历史命令',
  'panel.history.favoriteGroup': '收藏',
  'panel.history.favoriteError': '收藏失败',
  'panel.history.favoriteSuccess': '已收藏为常用命令',
  'panel.history.favoriteSuccessDetail': '可在「常用命令」面板的「收藏」分组中找到',
  'panel.history.title': '命令历史',
  'panel.history.clearTitle': '清空历史',
  'panel.history.searchPlaceholder': '搜索历史命令…',
  'panel.history.filterByConn': '按连接过滤',
  'panel.history.allConns': '全部连接',
  'panel.history.emptyTitle': '暂无历史记录',
  'panel.history.emptyHint': '在终端中执行（或通过常用命令发送）的命令会出现在这里，可收藏为常用命令',
  'panel.history.sourceSnippet': '命令库',
  'panel.history.rerun': '重新执行',
  'panel.history.favorite': '收藏为常用命令',
  'panel.history.clearDialogTitle': '清空命令历史',
  'panel.history.clearConfirm': '清空',
  'panel.history.clearMessageFiltered': '确定要清空当前筛选连接的命令历史吗？该操作不可撤销。',
  'panel.history.clearMessageAll': '确定要清空全部的命令历史吗？该操作不可撤销。',

  // LogPlayerDialog
  'panel.logPlayer.readError': '读取日志失败',
  'panel.logPlayer.parseError': '日志格式无法解析，文件可能损坏',
  'panel.logPlayer.legacyTooLarge': '旧格式日志过大（超过 64MB），建议使用 .cast 格式记录会话',
  'panel.logPlayer.restart': '从头重播',
  'panel.logPlayer.pause': '暂停',
  'panel.logPlayer.play': '播放',
  'panel.logPlayer.speed': '{speed}x 速度',
  'panel.logPlayer.close': '关闭',

  // PanelSkeleton
  'panel.skeleton.loading': '加载中…',

  // SessionLogsPanel
  'panel.logs.exportError': '导出失败',
  'panel.logs.exported': '已导出会话日志',
  'panel.logs.exporting': '导出中…',
  'panel.logs.playerLoading': '正在加载回放器…',
  'panel.logs.title': '会话日志',
  'panel.logs.openDir': '打开日志目录',
  'panel.logs.refresh': '刷新',
  'panel.logs.searchPlaceholder': '搜索会话名 / 日期…',
  'panel.logs.emptyTitle': '还没有会话日志',
  'panel.logs.emptySearchTitle': '没有匹配的日志',
  'panel.logs.emptyHint': '连接设备后会自动录制终端输入输出（设置中可关闭），录制文件可在此回放、导出',
  'panel.logs.emptySearchHint': '换个关键字试试',
  'panel.logs.formatText': '纯文本日志',
  'panel.logs.formatCast': '录制文件',
  'panel.logs.replay': '回放',
  'panel.logs.exportTextTitle': '导出纯文本（可直接 grep 或发给同事）',
  'panel.logs.exportCastTitle': '导出（可分享给他人或用 asciinema 播放）',
  'panel.logs.delete': '删除',
  'panel.logs.deleteTitle': '删除会话日志',
  'panel.logs.deleteConfirm': '删除',
  'panel.logs.deletePrefix': '确定删除日志',
  'panel.logs.deleteQuoted': '「{name}」',
  'panel.logs.deleteSuffix': '吗？该操作不可撤销。'
} as const

// 原文件中 BundleDialog 位于 Tunnel 之后，单独导出以保持合并后的键顺序不变
export const zhPanelsBundle = {
  // BundleDialog
  'panel.bundle.previewError': '读取打包信息失败',
  'panel.bundle.exportError': '打包失败',
  'panel.bundle.exported': '诊断打包已导出',
  'panel.bundle.doneTitle': '打包完成',
  'panel.bundle.title': '一键打包',
  'panel.bundle.close': '关闭',
  'panel.bundle.reveal': '在文件夹中显示',
  'panel.bundle.cancel': '取消',
  'panel.bundle.exporting': '打包中…',
  'panel.bundle.exportZip': '导出 zip',
  'panel.bundle.exportedCount': '已导出 {entries} 个文件（{size}）',
  'panel.bundle.resultHint':
    '包内包含：诊断报告（Markdown + HTML）、设备信息、以及勾选的日志/历史/配置备份。直接把 zip 发给研发或客户即可复现现场。',
  'panel.bundle.previewFailedHint':
    '读取打包信息失败，无法统计包内内容。可以关掉窗口重试，或用上方诊断报告单独导出。',
  'panel.bundle.loading': '正在统计可打包内容…',
  'panel.bundle.reportLabel': '报告：',
  'panel.bundle.deviceLabel': '设备：',
  'panel.bundle.deviceValue': '{name}（{host}）',
  'panel.bundle.profilePrefix': ' · 档案：',
  'panel.bundle.rowReportLabel': '诊断报告 + 设备信息',
  'panel.bundle.rowReportDetail': '始终包含（Markdown / HTML / 连接与档案信息）',
  'panel.bundle.rowLogsLabel': '会话日志',
  'panel.bundle.rowLogsDetail': '{count} 个录制文件 · {size}',
  'panel.bundle.rowLogsEmpty': '该设备暂无会话日志',
  'panel.bundle.rowHistoryLabel': '命令历史',
  'panel.bundle.rowHistoryDetail': '{count} 条命令',
  'panel.bundle.rowHistoryEmpty': '该设备暂无命令历史',
  'panel.bundle.rowBackupsLabel': '配置备份',
  'panel.bundle.rowBackupsDetail': '{count} 份配置备份',
  'panel.bundle.rowBackupsEmpty': '该设备暂无配置备份'
} as const

export const enPanelsHistory: Record<keyof typeof zhPanelsHistory, string> = {
  // HistoryPanel
  'panel.history.rerunName': 'History command',
  'panel.history.favoriteDesc': 'From history of {name}',
  'panel.history.favoriteGroup': 'Favorites',
  'panel.history.favoriteError': 'Failed to save snippet',
  'panel.history.favoriteSuccess': 'Saved to snippets',
  'panel.history.favoriteSuccessDetail': 'Find it in the "Favorites" group of the Commands panel',
  'panel.history.title': 'Command history',
  'panel.history.clearTitle': 'Clear history',
  'panel.history.searchPlaceholder': 'Search command history…',
  'panel.history.filterByConn': 'Filter by connection',
  'panel.history.allConns': 'All connections',
  'panel.history.emptyTitle': 'No command history',
  'panel.history.emptyHint':
    'Commands executed in terminals or sent from snippets appear here and can be saved as snippets',
  'panel.history.sourceSnippet': 'Snippet',
  'panel.history.rerun': 'Run again',
  'panel.history.favorite': 'Save as snippet',
  'panel.history.clearDialogTitle': 'Clear command history',
  'panel.history.clearConfirm': 'Clear',
  'panel.history.clearMessageFiltered':
    'Clear command history for the filtered connection? This cannot be undone.',
  'panel.history.clearMessageAll': 'Clear all command history? This cannot be undone.',

  // LogPlayerDialog
  'panel.logPlayer.readError': 'Failed to read log',
  'panel.logPlayer.parseError': 'Unable to parse log format; the file may be corrupted',
  'panel.logPlayer.legacyTooLarge': 'Legacy log too large (>64MB); recommend using .cast format for session recording',
  'panel.logPlayer.restart': 'Replay from start',
  'panel.logPlayer.pause': 'Pause',
  'panel.logPlayer.play': 'Play',
  'panel.logPlayer.speed': '{speed}x speed',
  'panel.logPlayer.close': 'Close',

  // PanelSkeleton
  'panel.skeleton.loading': 'Loading…',

  // SessionLogsPanel
  'panel.logs.exportError': 'Export failed',
  'panel.logs.exported': 'Session log exported',
  'panel.logs.exporting': 'Exporting…',
  'panel.logs.playerLoading': 'Loading player…',
  'panel.logs.title': 'Session logs',
  'panel.logs.openDir': 'Open log folder',
  'panel.logs.refresh': 'Refresh',
  'panel.logs.searchPlaceholder': 'Search session / date…',
  'panel.logs.emptyTitle': 'No session logs yet',
  'panel.logs.emptySearchTitle': 'No matching logs',
  'panel.logs.emptyHint':
    'Terminal I/O is recorded automatically after connecting (can be disabled in Settings). Recordings can be replayed or exported here.',
  'panel.logs.emptySearchHint': 'Try another keyword',
  'panel.logs.formatText': 'Plain text log',
  'panel.logs.formatCast': 'Recording',
  'panel.logs.replay': 'Replay',
  'panel.logs.exportTextTitle': 'Export plain text (ready for grep or sharing)',
  'panel.logs.exportCastTitle': 'Export recording (shareable or playable with asciinema)',
  'panel.logs.delete': 'Delete',
  'panel.logs.deleteTitle': 'Delete session log',
  'panel.logs.deleteConfirm': 'Delete',
  'panel.logs.deletePrefix': 'Delete log ',
  'panel.logs.deleteQuoted': '"{name}"',
  'panel.logs.deleteSuffix': '? This cannot be undone.'
}

export const enPanelsBundle: Record<keyof typeof zhPanelsBundle, string> = {
  // BundleDialog
  'panel.bundle.previewError': 'Failed to load bundle info',
  'panel.bundle.exportError': 'Bundle export failed',
  'panel.bundle.exported': 'Diagnostic bundle exported',
  'panel.bundle.doneTitle': 'Bundle ready',
  'panel.bundle.title': 'Export bundle',
  'panel.bundle.close': 'Close',
  'panel.bundle.reveal': 'Show in folder',
  'panel.bundle.cancel': 'Cancel',
  'panel.bundle.exporting': 'Bundling…',
  'panel.bundle.exportZip': 'Export zip',
  'panel.bundle.exportedCount': 'Exported {entries} files ({size})',
  'panel.bundle.resultHint':
    'Includes: diagnostic report (Markdown + HTML), device info, and selected logs/history/config backups. Share the zip directly for troubleshooting.',
  'panel.bundle.previewFailedHint':
    'Could not load bundle summary. Close and retry, or export the diagnostic report individually above.',
  'panel.bundle.loading': 'Collecting bundle contents…',
  'panel.bundle.reportLabel': 'Report: ',
  'panel.bundle.deviceLabel': 'Device: ',
  'panel.bundle.deviceValue': '{name} ({host})',
  'panel.bundle.profilePrefix': ' · Profile: ',
  'panel.bundle.rowReportLabel': 'Diagnostic report + device info',
  'panel.bundle.rowReportDetail': 'Always included (Markdown / HTML / connection & profile info)',
  'panel.bundle.rowLogsLabel': 'Session logs',
  'panel.bundle.rowLogsDetail': '{count} recordings · {size}',
  'panel.bundle.rowLogsEmpty': 'No session logs for this device',
  'panel.bundle.rowHistoryLabel': 'Command history',
  'panel.bundle.rowHistoryDetail': '{count} commands',
  'panel.bundle.rowHistoryEmpty': 'No command history for this device',
  'panel.bundle.rowBackupsLabel': 'Config backups',
  'panel.bundle.rowBackupsDetail': '{count} backups',
  'panel.bundle.rowBackupsEmpty': 'No config backups for this device'
}
