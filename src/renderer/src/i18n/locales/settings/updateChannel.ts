// 发布线专属 settings 词条：多通道更新 / 诊断包导出 / 系统减少动效提示
// 实验库没有这些功能（updaterChannel / support 只在发布库），这批键只存在于本库；
// 单独成文件是为了跨库同步 settings/* 时不被实验库版本整片覆盖掉。
// 文案与拆分前发布库 settings.ts 逐字一致，改动请同步核对 CHANGELOG 用语。

export const zhSettingsUpdateChannel = {
  'settings.ext.errorLog.exportBundleTitle':
    '导出诊断包（应用信息 + 错误日志 + 运行日志 + 设置 + 启动日志）',
  'settings.ext.errorLog.exportBundleDone': '诊断包已导出',
  'settings.ext.errorLog.tabEntries': '错误记录',
  'settings.ext.errorLog.tabRuntime': '运行日志',
  'settings.ext.errorLog.runtimeSummary': 'runtime.log {active} / 上限 {max}（滚动备份 {prev}）',
  'settings.ext.errorLog.runtimeTruncated': '· 仅展示末尾 128 KB',
  'settings.ext.errorLog.runtimeEmpty': '运行日志为空（异常与关键诊断事件会自动脱敏写入 runtime.log）',
  'settings.ext.errorLog.runtimeLoadFailed': '读取运行日志失败，请点击刷新重试',
  'settings.ext.errorLog.runtimeCopy': '复制运行日志',
  'settings.ext.errorLog.runtimeClear': '清空运行日志',
  'settings.ext.errorLog.runtimeCleared': '已清空运行日志',
  'settings.ext.errorLog.runtimeSearchPlaceholder': '按关键词过滤运行日志行…',
  'settings.ext.exp.motionSystemReduced': '（当前系统已开启「减少动态效果」，动效实际处于关闭状态）',
  'update.download': '下载更新',
  'update.restartInstall': '重启并安装',
  'update.checking': '检查中…',
  'update.checkNow': '立即检查',
  'update.openRelease': '打开发布页',
  'update.openGitee': '从 Gitee 下载',
  'update.openGitee.title': '国内镜像（Gitee）：GitHub 拉不动时从这里手动下载',
  'update.autoCheck': '启动时自动检查',
  'update.autoCheck.hint':
    '启动几秒后静默查一次（只读几 KB 的版本文件），有新版会在标题栏亮出「更新」',
  'update.autoDownload': '自动下载安装包',
  'update.autoDownload.hint': '默认关闭。现场网络按流量计费，几十兆的包在下之前应该由你点头',
  'update.channel': '更新通道',
  'update.channel.placeholder': '留空 = 自动（优先 Gitee 国内源，不通自动回退）',
  'update.channel.hint':
    '默认「自动」只在一跳官方源（Gitee 国内源 / GitHub 官方）间回退，不会静默连接第三方加速站；如需加速站请手动点选预设或填镜像前缀 / 内网 …/releases/latest/download 目录。',
  'update.channel.auto': '自动（优先国内）',
  'update.channel.gitee': 'Gitee 国内源',
  'update.channel.github': 'GitHub 官方',
  'update.proxy': '更新专用代理',
  'update.proxy.placeholder': 'http://127.0.0.1:7897（留空跟随系统代理）',
  'update.proxy.hint':
    '只影响更新包的下载，不影响 SSH 连接。填上本地代理后，「自动」模式会优先走 GitHub 官方源以享差量更新；改完对下一次检查即生效。',
  'update.meta.current': '当前版本 v{version}',
  'update.meta.latest': ' ｜ 发布源最新 v{version}',
  'update.meta.source': ' ｜ 通道：{source}',
  'update.status.unchecked': '尚未检查更新',
  'update.status.checking': '正在检查更新…',
  'update.status.available': '发现新版本 v{version}',
  'update.status.downloading': '正在下载 v{version}…',
  'update.status.downloaded': 'v{version} 已下载，重启即可完成更新',
  'update.status.error': '检查更新失败',
  'update.status.latest': '已是最新版本 v{version}',
  'update.unsignedWarning':
    '注意：当前发行包未进行代码签名。同源校验仅保障下载完整性，无法防分发源失陷；请确认来源可信后再运行安装。',
  'update.installConfirm.title': '确认重启并安装更新',
  'update.installConfirm.body':
    '即将退出 Portix 并启动 v{version} 安装程序。请先保存正在编辑的远端文件并确认活跃终端任务可中断。',
  'update.installConfirm.proceed': '确认重启并安装',
  'update.installConfirm.cancel': '暂不安装'
} as const

export const enSettingsUpdateChannel: Record<keyof typeof zhSettingsUpdateChannel, string> = {
  'settings.ext.errorLog.exportBundleTitle':
    'Export diagnostics bundle (app info + error log + runtime log + settings + boot log)',
  'settings.ext.errorLog.exportBundleDone': 'Diagnostics bundle exported',
  'settings.ext.errorLog.tabEntries': 'Error entries',
  'settings.ext.errorLog.tabRuntime': 'Runtime log',
  'settings.ext.errorLog.runtimeSummary': 'runtime.log {active} / cap {max} (prev {prev})',
  'settings.ext.errorLog.runtimeTruncated': '· showing last 128 KB',
  'settings.ext.errorLog.runtimeEmpty':
    'Runtime log is empty (errors and diagnostics are auto-redacted and appended to runtime.log)',
  'settings.ext.errorLog.runtimeLoadFailed':
    'Failed to read runtime log. Click refresh to retry.',
  'settings.ext.errorLog.runtimeCopy': 'Copy runtime log',
  'settings.ext.errorLog.runtimeClear': 'Clear runtime log',
  'settings.ext.errorLog.runtimeCleared': 'Runtime log cleared',
  'settings.ext.errorLog.runtimeSearchPlaceholder': 'Filter runtime log lines…',
  'settings.ext.exp.motionSystemReduced': ' (Windows "Reduce motion" is active; motion is off)',
  'update.download': 'Download update',
  'update.restartInstall': 'Restart & install',
  'update.checking': 'Checking…',
  'update.checkNow': 'Check now',
  'update.openRelease': 'Release page',
  'update.openGitee': 'Download from Gitee',
  'update.openGitee.title': 'China mirror (Gitee): manual download fallback when GitHub is slow',
  'update.autoCheck': 'Check automatically on startup',
  'update.autoCheck.hint':
    'Silently checks a few KB manifest after launch and lights up an Update chip in the title bar',
  'update.autoDownload': 'Auto-download installer',
  'update.autoDownload.hint':
    'Off by default so metered field networks never pull tens of MB without confirmation',
  'update.channel': 'Update channel',
  'update.channel.placeholder': 'Empty = Auto (Gitee first in China, automatic fallback)',
  'update.channel.hint':
    'Auto only falls back between first-party sources (Gitee / GitHub) and never relays to third-party mirrors silently; select a preset explicitly or enter a mirror prefix / intranet …/releases/latest/download URL.',
  'update.channel.auto': 'Auto (China first)',
  'update.channel.gitee': 'Gitee mirror',
  'update.channel.github': 'GitHub official',
  'update.proxy': 'Update proxy',
  'update.proxy.placeholder': 'http://127.0.0.1:7897 (empty = follow system proxy)',
  'update.proxy.hint':
    'Applies to updates only, never SSH sessions. With a proxy set, Auto prefers GitHub first for differential updates; takes effect on the next check.',
  'update.meta.current': 'Current v{version}',
  'update.meta.latest': ' | Latest v{version}',
  'update.meta.source': ' | Channel: {source}',
  'update.status.unchecked': 'Not checked yet',
  'update.status.checking': 'Checking for updates…',
  'update.status.available': 'Update available: v{version}',
  'update.status.downloading': 'Downloading v{version}…',
  'update.status.downloaded': 'v{version} downloaded — restart to install',
  'update.status.error': 'Update check failed',
  'update.status.latest': 'Up to date (v{version})',
  'update.unsignedWarning':
    'Note: This release is not code-signed. Same-origin verification checks download integrity only and cannot protect against a compromised distribution source; verify the source before installing.',
  'update.installConfirm.title': 'Restart & install update',
  'update.installConfirm.body':
    'Portix will quit and launch the v{version} installer. Save any open edits and ensure active terminal sessions can be closed.',
  'update.installConfirm.proceed': 'Restart & install',
  'update.installConfirm.cancel': 'Cancel'
}
