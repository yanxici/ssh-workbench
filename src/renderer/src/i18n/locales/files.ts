// files 词典入口：按界面职责拆分到 ./files/*，此处按原键顺序合并重导出
// 拆分原因：原单文件约 31 KB，中文每字 3 字节，超出 20 KB 文件体积门禁
import { enFilesCommon, zhFilesCommon } from './files/common'
import { enFilesExplorer, zhFilesExplorer } from './files/explorer'
import { enFilesTransfer, zhFilesTransfer } from './files/transfer'

export const zhFiles = {
  ...zhFilesCommon,
  ...zhFilesExplorer,
  ...zhFilesTransfer
} as const

export const enFiles: Record<keyof typeof zhFiles, string> = {
  ...enFilesCommon,
  ...enFilesExplorer,
  ...enFilesTransfer
}
