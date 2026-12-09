import type * as React from 'react'
import { ExportDialog } from './connTransfer/ExportDialog'
import { ImportDialog } from './connTransfer/ImportDialog'

/**
 * 连接导出 / 导入：导出文件发给同事，对方导入后直接可用
 * （密码在对方机器上重新加密保存，私钥写入对方数据目录并改写路径）。
 *
 * 本文件只保留门面：导出 / 导入两个弹窗与共用的小部件拆在 connTransfer/ 下，
 * 侧栏（connectionSidebar/ConnDialogs）通过 lazy(import('../ConnTransferDialog')) 按需加载，导出名不能变。
 */
export function ConnTransferDialog({
  mode,
  onClose
}: {
  mode: 'export' | 'import' | null
  onClose: () => void
}): React.JSX.Element | null {
  if (mode === 'export') return <ExportDialog onClose={onClose} />
  if (mode === 'import') return <ImportDialog onClose={onClose} />
  return null
}
