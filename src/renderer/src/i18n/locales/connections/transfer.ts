// 连接通用文案 / connectionStore / ConnTransferDialog 导入导出 词典分片
// 从 connections.ts 拆出以满足单文件 ≤ 20 KB 门禁，由 connections.ts 按原顺序合并重导出

export const zhConnectionsTransfer = {
  'conn.ui.defaultGroup': '默认',
  'conn.ui.cancel': '取消',
  'conn.ui.confirm': '确定',
  'conn.ui.delete': '删除',
  'conn.ui.selectAll': '全选',
  'conn.ui.selectNone': '全不选',
  'conn.ui.listSep': '；',
  'conn.ui.commaSep': '，',

  /* connectionStore */
  'conn.ui.store.saveFailed': '保存连接失败',
  'conn.ui.store.removeManyFailed': '批量删除失败',
  'conn.ui.store.updateTagsFailed': '批量改标签失败',
  'conn.ui.store.groupExists': '分组「{group}」已存在',
  'conn.ui.store.renameGroupFailed': '重命名分组失败',
  'conn.ui.store.deleteGroupFailed': '删除分组失败',
  'conn.ui.store.moveGroupFailed': '移动分组失败',

  /* ConnTransferDialog - Export */
  'conn.ui.export.title': '导出连接',
  'conn.ui.export.errSelectGroup': '请至少选择一个分组',
  'conn.ui.export.errPassLength': '口令至少 4 位',
  'conn.ui.export.errPassMismatch': '两次输入的口令不一致',
  'conn.ui.export.failed': '导出失败',
  'conn.ui.export.warnNoPassword': '{count} 条密码连接本机没有可用密码',
  'conn.ui.export.warnMissingKeys': '{count} 条私钥连接找不到私钥文件',
  'conn.ui.export.warnDroppedJumps': '{count} 个跳板机不在导出范围内，已去掉',
  'conn.ui.export.done': '已导出 {count} 条连接{keySuffix}',
  'conn.ui.export.doneKeySuffix': '，私钥 {count} 个',
  'conn.ui.export.submit': '导出 {count} 条',
  'conn.ui.export.scope': '导出范围',
  'conn.ui.export.scopeHint': '共 {count} 个分组',
  'conn.ui.export.includeSecrets': '带上密码和私钥',
  'conn.ui.export.includeSecretsHint':
    '对方导入后直接能登录。关闭则只导出连接信息，对方需自己补密码。',
  'conn.ui.export.usePass': '设置口令加密文件',
  'conn.ui.export.usePassHint': '导入时需要输入这个口令。口令忘了文件就打不开。',
  'conn.ui.export.passPlaceholder': '口令（至少 4 位）',
  'conn.ui.export.passConfirmPlaceholder': '再输入一次',
  'conn.ui.export.plaintextWarning':
    '文件里是明文密码和私钥，拿到文件的人可以登录这些设备。建议设置口令，或只通过可信渠道发送。',

  /* ConnTransferDialog - Import */
  'conn.ui.import.title': '导入连接',
  'conn.ui.import.readFailed': '无法读取文件',
  'conn.ui.import.failed': '导入失败',
  'conn.ui.import.partAdded': '新增 {count}',
  'conn.ui.import.partUpdated': '覆盖 {count}',
  'conn.ui.import.partSkipped': '跳过重复 {count}',
  'conn.ui.import.partReplaced': '已替换全部，共 {count} 条',
  'conn.ui.import.partInvalid': '格式不对忽略 {count}',
  'conn.ui.import.detailKeysWritten': '已保存 {count} 个私钥文件',
  'conn.ui.import.detailInvalidKeys':
    '{count} 个私钥文件格式无法识别，已跳过（相关连接需重新选私钥）',
  'conn.ui.import.detailPendingPorts':
    '{count} 条串口连接的端口需要重新选择（对方机器上的 COM 号在本机不适用）',
  'conn.ui.import.done': '导入完成：{summary}',
  'conn.ui.import.unlock': '解锁',
  'conn.ui.import.submit': '导入',
  'conn.ui.import.filePass': '文件口令',
  'conn.ui.import.filePassHint': '导出时设置的口令',
  'conn.ui.import.reading': '正在读取…',
  'conn.ui.import.statConnections': '连接',
  'conn.ui.import.statSecrets': '带凭据',
  'conn.ui.import.statKeys': '私钥文件',
  'conn.ui.import.serialSummary': '其中 {count} 条是串口连接。',
  'conn.ui.import.serialPending':
    ' 有 {count} 条的端口在本机找不到，导入后需要重新选择端口才能连接。',
  'conn.ui.import.serialMatched': ' 端口已按 USB 身份对上，导入后可直接使用。',
  'conn.ui.import.groupsLabel': '包含分组',
  'conn.ui.import.duplicatesOverwrite': '用文件里的覆盖',
  'conn.ui.import.modeLabel': '导入方式',
  'conn.ui.import.modeSkip': '合并（跳过重复）',
  'conn.ui.import.modeOverwrite': '合并（覆盖重复）',
  'conn.ui.import.modeReplace': '覆盖全部',
  'conn.ui.import.replaceWarning':
    '将清空本机现有的 {existing} 条连接及已保存密码，并用此备份中的 {incoming} 条连接整体替换，操作不可撤销。',
  'conn.ui.import.replaceWarningEmpty':
    '当前本机没有现有连接，将直接导入备份中的 {incoming} 条连接。',
  'conn.ui.import.replaceConfirmTitle': '确认覆盖全部连接',
  'conn.ui.import.replaceConfirmMessage':
    '这会删除本机现有的 {existing} 条连接及其已保存凭据，并替换为备份中的 {incoming} 条连接。确定继续吗？',
  'conn.ui.import.replaceConfirmSubmit': '覆盖全部',
  'conn.ui.import.invalidIgnored': '{count} 条格式不对，会被忽略。'
} as const

export const enConnectionsTransfer: Record<keyof typeof zhConnectionsTransfer, string> = {
  'conn.ui.defaultGroup': 'Default',
  'conn.ui.cancel': 'Cancel',
  'conn.ui.confirm': 'Confirm',
  'conn.ui.delete': 'Delete',
  'conn.ui.selectAll': 'Select all',
  'conn.ui.selectNone': 'Clear',
  'conn.ui.listSep': '; ',
  'conn.ui.commaSep': ', ',

  /* connectionStore */
  'conn.ui.store.saveFailed': 'Failed to save connection',
  'conn.ui.store.removeManyFailed': 'Failed to delete connections',
  'conn.ui.store.updateTagsFailed': 'Failed to update tags',
  'conn.ui.store.groupExists': 'Group "{group}" already exists',
  'conn.ui.store.renameGroupFailed': 'Failed to rename group',
  'conn.ui.store.deleteGroupFailed': 'Failed to delete group',
  'conn.ui.store.moveGroupFailed': 'Failed to move to group',

  /* ConnTransferDialog - Export */
  'conn.ui.export.title': 'Export connections',
  'conn.ui.export.errSelectGroup': 'Select at least one group',
  'conn.ui.export.errPassLength': 'Passphrase must be at least 4 characters',
  'conn.ui.export.errPassMismatch': 'Passphrases do not match',
  'conn.ui.export.failed': 'Export failed',
  'conn.ui.export.warnNoPassword': '{count} password connection(s) have no stored password',
  'conn.ui.export.warnMissingKeys': '{count} key connection(s) are missing their key file',
  'conn.ui.export.warnDroppedJumps': '{count} jump host(s) outside export scope were omitted',
  'conn.ui.export.done': 'Exported {count} connection(s){keySuffix}',
  'conn.ui.export.doneKeySuffix': ', {count} private key(s)',
  'conn.ui.export.submit': 'Export ({count})',
  'conn.ui.export.scope': 'Groups to export',
  'conn.ui.export.scopeHint': '{count} groups total',
  'conn.ui.export.includeSecrets': 'Include passwords and private keys',
  'conn.ui.export.includeSecretsHint':
    'Recipients can connect right away after importing. Turn off to export host settings only.',
  'conn.ui.export.usePass': 'Encrypt file with passphrase',
  'conn.ui.export.usePassHint':
    'Required when importing. If forgotten, the file cannot be opened.',
  'conn.ui.export.passPlaceholder': 'Passphrase (min 4 chars)',
  'conn.ui.export.passConfirmPlaceholder': 'Confirm passphrase',
  'conn.ui.export.plaintextWarning':
    'Passwords and private keys are stored in plain text inside this file. Set a passphrase or share only over a trusted channel.',

  /* ConnTransferDialog - Import */
  'conn.ui.import.title': 'Import connections',
  'conn.ui.import.readFailed': 'Could not read file',
  'conn.ui.import.failed': 'Import failed',
  'conn.ui.import.partAdded': 'added {count}',
  'conn.ui.import.partUpdated': 'overwritten {count}',
  'conn.ui.import.partSkipped': 'skipped {count}',
  'conn.ui.import.partReplaced': 'replaced all ({count})',
  'conn.ui.import.partInvalid': 'invalid {count}',
  'conn.ui.import.detailKeysWritten': 'Saved {count} private key file(s)',
  'conn.ui.import.detailInvalidKeys':
    '{count} private key file(s) unrecognized and skipped (re-select keys manually)',
  'conn.ui.import.detailPendingPorts':
    '{count} serial connection(s) need port re-selection (remote COM ports differ locally)',
  'conn.ui.import.done': 'Import complete: {summary}',
  'conn.ui.import.unlock': 'Unlock',
  'conn.ui.import.submit': 'Import',
  'conn.ui.import.filePass': 'File passphrase',
  'conn.ui.import.filePassHint': 'Passphrase set when exporting',
  'conn.ui.import.reading': 'Reading…',
  'conn.ui.import.statConnections': 'Connections',
  'conn.ui.import.statSecrets': 'With secrets',
  'conn.ui.import.statKeys': 'Key files',
  'conn.ui.import.serialSummary': '{count} of them are serial connections.',
  'conn.ui.import.serialPending':
    ' {count} port(s) were not found locally and must be re-selected before connecting.',
  'conn.ui.import.serialMatched': ' Ports matched by USB identity and are ready to use.',
  'conn.ui.import.groupsLabel': 'Groups included',
  'conn.ui.import.duplicatesOverwrite': 'Overwrite with file',
  'conn.ui.import.modeLabel': 'Import mode',
  'conn.ui.import.modeSkip': 'Merge (skip)',
  'conn.ui.import.modeOverwrite': 'Merge (overwrite)',
  'conn.ui.import.modeReplace': 'Replace all',
  'conn.ui.import.replaceWarning':
    'All {existing} existing local connection(s) and saved passwords will be cleared and replaced with {incoming} connection(s) from this backup. This cannot be undone.',
  'conn.ui.import.replaceWarningEmpty':
    'No existing local connections to clear; {incoming} connection(s) from this backup will be imported.',
  'conn.ui.import.replaceConfirmTitle': 'Replace all connections',
  'conn.ui.import.replaceConfirmMessage':
    'This will delete all {existing} existing local connection(s) and their saved credentials, replacing them with {incoming} connection(s) from the backup. Continue?',
  'conn.ui.import.replaceConfirmSubmit': 'Replace all',
  'conn.ui.import.invalidIgnored': '{count} malformed entry(ies) will be ignored.'
}
