// 设置扩展：已知主机指纹 / 栏宽 / 通知 / 输出高亮 词典分片
// 从 settings.ts 拆出以满足单文件 ≤ 20 KB 门禁，由 settings.ts 按原顺序合并重导出

export const zhSettingsExtHighlight = {
  'settings.ext.knownHosts.probeFailed': '{key} 探测失败：{error}',
  'settings.ext.knownHosts.upToDateTitle': '指纹无需更新',
  'settings.ext.knownHosts.upToDateDetail': '{key} 与设备当前一致',
  'settings.ext.knownHosts.updatedPartial': '已更新 {done} 条，{failed} 条失败',
  'settings.ext.knownHosts.updatedAll': '已更新 {done} 条指纹',
  'settings.ext.knownHosts.updatedDetail': '下次连接会按新指纹校验',
  'settings.ext.knownHosts.refreshPartial': '刷新完成，{failed} 台探测失败',
  'settings.ext.knownHosts.refreshAllMatch': '全部指纹均与设备一致',
  'settings.ext.knownHosts.refreshPartialDetail': '离线设备/端口不通会探测失败，可单独重试',
  'settings.ext.knownHosts.changedTitle': '有 {count} 台设备的指纹已变化',
  'settings.ext.knownHosts.changedDetail': '请逐条确认后再更新',
  'settings.ext.knownHosts.empty': '暂无记录。连接过的设备会在严格校验开启时自动记录。',
  'settings.ext.knownHosts.checkAllTitle': '逐台探测设备当前的主机指纹，只列出真的发生变化的',
  'settings.ext.knownHosts.checkAll': '检查全部更新',
  'settings.ext.knownHosts.hint': '设备重装或固件升级后指纹会变，连接被拒时在这里更新即可',
  'settings.ext.knownHosts.probeOneTitle': '探测设备当前指纹并更新（会先展示旧值与新值对比）',
  'settings.ext.knownHosts.removeTitle': '删除该记录（设备重装后需要）',
  'settings.ext.knownHosts.removeError': '删除主机指纹记录失败',
  'settings.ext.knownHosts.removed': '已删除主机指纹记录',
  'settings.ext.knownHosts.confirmTitle': '更新主机指纹',
  'settings.ext.knownHosts.confirmBtn': '确认更新',
  'settings.ext.knownHosts.confirmDesc':
    '以下设备的指纹与本地记录不一致。如果设备确实重装过系统或升级过固件，可以确认更新；否则说明连接可能被中间人劫持，请先核实。',

  'settings.ext.layout.resetPaneTitle': '{pane}恢复默认 {size}px',
  'settings.ext.layout.resetAllDone': '栏宽已全部恢复默认',
  'settings.ext.layout.resetAll': '全部恢复默认',

  'settings.ext.notify.enabled': '任务完成通知',
  'settings.ext.notify.enabledHint':
    '批量执行、诊断巡检、固件升级、文件传输、设备扫描结束时提示；总开关关掉后不再有任何任务提示',
  'settings.ext.notify.system': '窗口在后台时用系统通知',
  'settings.ext.notify.systemHint':
    '失焦时弹 Windows 通知（收进操作中心，点了能跳回对应标签）；窗口在前台时只显示应用内提示',
  'settings.ext.notify.sound': '提示音',
  'settings.ext.notify.soundHint': '系统通知带声音；现场多人办公时建议关闭',
  'settings.ext.notify.heuristic': '疑似完成（启发式）',
  'settings.ext.notify.heuristicHint':
    '终端静默 1.5 秒以上且窗口在后台时提示「疑似完成」。靠「没动静了」来猜，可能误报，所以默认关闭',
  'settings.ext.notify.muted': '已静音的连接',
  'settings.ext.notify.mutedHint': '在这台设备的标签上右键「本连接不弹通知」可随时取消',
  'settings.ext.notify.unmuteTitle': '点击取消静音',

  'settings.ext.highlight.newRuleName': '新规则',
  'settings.ext.highlight.introPrefix':
    '命中的行整行上色（左侧色条 + 底色 + 右侧刻度）。规则按顺序取第一条命中的，先定义先赢；匹配前会先剥掉终端的颜色/光标转义序列，所以被着色拆开的单词（如 ',
  'settings.ext.highlight.introSuffix': '）也能命中。',
  'settings.ext.highlight.enable': '启用输出高亮',
  'settings.ext.highlight.enableHint': '关闭后已有的染色立即清除，历史输出不受影响',
  'settings.ext.highlight.empty':
    '还没有任何规则。点下面的「新增规则」，或恢复内置的两条（错误 / 警告）。',
  'settings.ext.highlight.maxReached': '已达到 {max} 条上限',
  'settings.ext.highlight.addTitle': '新增一条规则',
  'settings.ext.highlight.add': '新增规则',
  'settings.ext.highlight.resetTitle': '恢复内置的两条规则（错误 / 警告），会覆盖当前全部规则',
  'settings.ext.highlight.reset': '恢复默认',
  'settings.ext.highlight.import': '导入',
  'settings.ext.highlight.importTitle': '从 JSON 文件导入输出高亮规则',
  'settings.ext.highlight.importMerge': '追加合并（跳过重复）',
  'settings.ext.highlight.importReplace': '覆盖当前规则',
  'settings.ext.highlight.export': '导出',
  'settings.ext.highlight.exportTitle': '导出当前输出高亮规则为 JSON 文件',
  'settings.ext.highlight.exportEmptyTitle': '暂无可导出的规则',
  'settings.ext.highlight.exportDone': '已导出 {count} 条输出高亮规则',
  'settings.ext.highlight.exportFailed': '导出规则失败',
  'settings.ext.highlight.importFailed': '导入规则失败',
  'settings.ext.highlight.importInvalidFormat': '文件不是有效的输出高亮规则 JSON',
  'settings.ext.highlight.importEmptyFile': '文件中没有可导入的规则',
  'settings.ext.highlight.importDoneMerge': '已导入 {added} 条规则',
  'settings.ext.highlight.importDoneReplace': '已覆盖为 {added} 条规则',
  'settings.ext.highlight.importDetailSkipped': '跳过重复 {count} 条',
  'settings.ext.highlight.importDetailInvalid': '忽略无效 {count} 条',
  'settings.ext.highlight.importDetailTruncated': '超出 {max} 条上限截断 {count} 条',
  'settings.ext.highlight.importDetailSep': '，',
  'settings.ext.highlight.stats': '{total}/{max} 条 · 生效 {active} 条',
  'settings.ext.highlight.invalidCount': '· {count} 条有误',
  'settings.ext.highlight.namePlaceholder': '规则名（仅用于识别）',
  'settings.ext.highlight.bgTitle': '整行底色',
  'settings.ext.highlight.fgTitle': '文字颜色',
  'settings.ext.highlight.deleteTitle': '删除这条规则',
  'settings.ext.highlight.patternPlaceholder': '正则表达式，例如 \\berror\\b',
  'settings.ext.highlight.flagsTitle':
    '标志只支持 i / m / s / u（g、y 有状态，会残留 lastIndex，已被自动去掉）',
  'settings.ext.highlight.invalidRegex': '正则无效：{error}',
  'settings.ext.highlight.riskWarn': '回溯风险：{reasons}（仍会保存，注意长输出时可能卡顿）',
  'settings.ext.highlight.colorSet': '{title}：{color}（点击修改，右键清空）',
  'settings.ext.highlight.colorUnset': '{title}：未设置（点击启用）',
  'settings.ext.highlight.previewTitle': '试匹配',
  'settings.ext.highlight.previewStats': '{matched}/{total} 行命中 · 耗时 {ms}ms',
  'settings.ext.highlight.previewSlow': '（偏高，注意长输出下的卡顿）'
} as const

export const enSettingsExtHighlight: Record<keyof typeof zhSettingsExtHighlight, string> = {
  'settings.ext.knownHosts.probeFailed': 'Probe failed for {key}: {error}',
  'settings.ext.knownHosts.upToDateTitle': 'Fingerprint up to date',
  'settings.ext.knownHosts.upToDateDetail': '{key} matches the device',
  'settings.ext.knownHosts.updatedPartial': 'Updated {done}, {failed} failed',
  'settings.ext.knownHosts.updatedAll': 'Updated {done} fingerprint(s)',
  'settings.ext.knownHosts.updatedDetail':
    'Next connection will verify against the new fingerprint',
  'settings.ext.knownHosts.refreshPartial': 'Scan finished; {failed} host(s) failed to probe',
  'settings.ext.knownHosts.refreshAllMatch': 'All fingerprints match devices',
  'settings.ext.knownHosts.refreshPartialDetail':
    'Offline hosts or unreachable ports fail; retry individually',
  'settings.ext.knownHosts.changedTitle': '{count} host fingerprint(s) changed',
  'settings.ext.knownHosts.changedDetail': 'Review and confirm before updating',
  'settings.ext.knownHosts.empty':
    'No known hosts yet. Hosts are saved automatically when strict checking is on.',
  'settings.ext.knownHosts.checkAllTitle':
    'Probe each host and list only changed fingerprints',
  'settings.ext.knownHosts.checkAll': 'Check all',
  'settings.ext.knownHosts.hint':
    'Fingerprints change after OS reinstall or firmware upgrade; update them here if rejected',
  'settings.ext.knownHosts.probeOneTitle':
    'Probe host and update fingerprint (shows diff before saving)',
  'settings.ext.knownHosts.removeTitle': 'Remove entry',
  'settings.ext.knownHosts.removeError': 'Failed to remove host key',
  'settings.ext.knownHosts.removed': 'Host key removed',
  'settings.ext.knownHosts.confirmTitle': 'Update host fingerprints',
  'settings.ext.knownHosts.confirmBtn': 'Confirm update',
  'settings.ext.knownHosts.confirmDesc':
    'The following hosts returned different fingerprints. Confirm only if the device was reinstalled or upgraded; otherwise verify to rule out MITM.',

  'settings.ext.layout.resetPaneTitle': 'Reset {pane} to {size}px',
  'settings.ext.layout.resetAllDone': 'All pane widths reset to default',
  'settings.ext.layout.resetAll': 'Reset all to default',

  'settings.ext.notify.enabled': 'Task completion notifications',
  'settings.ext.notify.enabledHint':
    'Notify when batch, diagnostics, firmware, transfer or discovery finishes',
  'settings.ext.notify.system': 'OS notifications when unfocused',
  'settings.ext.notify.systemHint':
    'Show native toast when window is in background (clicking focuses the tab)',
  'settings.ext.notify.sound': 'Notification sound',
  'settings.ext.notify.soundHint': 'Play sound with OS notifications',
  'settings.ext.notify.heuristic': 'Idle heuristic alert',
  'settings.ext.notify.heuristicHint':
    'Notify when background terminal goes silent for >1.5s; may false-positive, off by default',
  'settings.ext.notify.muted': 'Muted connections',
  'settings.ext.notify.mutedHint':
    'Right-click a tab to mute/unmute notifications for that connection',
  'settings.ext.notify.unmuteTitle': 'Click to unmute',

  'settings.ext.highlight.newRuleName': 'New rule',
  'settings.ext.highlight.introPrefix':
    'Matched lines are highlighted full-width (bar + background + ruler). First matching rule wins; ANSI sequences are stripped before matching, so split words like ',
  'settings.ext.highlight.introSuffix': ' still match.',
  'settings.ext.highlight.enable': 'Enable output highlighting',
  'settings.ext.highlight.enableHint':
    'Disabling clears active highlights immediately without altering history',
  'settings.ext.highlight.empty':
    'No rules yet. Click "Add rule" below or restore the built-in defaults.',
  'settings.ext.highlight.maxReached': 'Reached limit of {max} rules',
  'settings.ext.highlight.addTitle': 'Add a rule',
  'settings.ext.highlight.add': 'Add rule',
  'settings.ext.highlight.resetTitle':
    'Restore built-in rules (Error / Warning), replacing current list',
  'settings.ext.highlight.reset': 'Reset defaults',
  'settings.ext.highlight.import': 'Import',
  'settings.ext.highlight.importTitle': 'Import highlight rules from a JSON file',
  'settings.ext.highlight.importMerge': 'Merge (skip duplicates)',
  'settings.ext.highlight.importReplace': 'Replace current rules',
  'settings.ext.highlight.export': 'Export',
  'settings.ext.highlight.exportTitle': 'Export current highlight rules to a JSON file',
  'settings.ext.highlight.exportEmptyTitle': 'No rules to export',
  'settings.ext.highlight.exportDone': 'Exported {count} highlight rule(s)',
  'settings.ext.highlight.exportFailed': 'Failed to export rules',
  'settings.ext.highlight.importFailed': 'Failed to import rules',
  'settings.ext.highlight.importInvalidFormat': 'File is not a valid highlight rules JSON',
  'settings.ext.highlight.importEmptyFile': 'No valid rules found in the file',
  'settings.ext.highlight.importDoneMerge': 'Imported {added} rule(s)',
  'settings.ext.highlight.importDoneReplace': 'Replaced with {added} rule(s)',
  'settings.ext.highlight.importDetailSkipped': '{count} duplicate(s) skipped',
  'settings.ext.highlight.importDetailInvalid': '{count} invalid item(s) ignored',
  'settings.ext.highlight.importDetailTruncated': '{count} truncated over {max}-rule limit',
  'settings.ext.highlight.importDetailSep': ', ',
  'settings.ext.highlight.stats': '{total}/{max} · {active} active',
  'settings.ext.highlight.invalidCount': '· {count} invalid',
  'settings.ext.highlight.namePlaceholder': 'Rule name',
  'settings.ext.highlight.bgTitle': 'Line background',
  'settings.ext.highlight.fgTitle': 'Text colour',
  'settings.ext.highlight.deleteTitle': 'Delete rule',
  'settings.ext.highlight.patternPlaceholder': 'Regex pattern, e.g. \\berror\\b',
  'settings.ext.highlight.flagsTitle':
    'Supported flags: i / m / s / u (g and y are stripped automatically)',
  'settings.ext.highlight.invalidRegex': 'Invalid regex: {error}',
  'settings.ext.highlight.riskWarn':
    'Backtracking risk: {reasons} (saved anyway; may lag on long output)',
  'settings.ext.highlight.colorSet': '{title}: {color} (click to edit, right-click to clear)',
  'settings.ext.highlight.colorUnset': '{title}: unset (click to set)',
  'settings.ext.highlight.previewTitle': 'Test match',
  'settings.ext.highlight.previewStats': '{matched}/{total} line(s) matched · {ms}ms',
  'settings.ext.highlight.previewSlow': ' (slow — watch for lag on long output)'
}
