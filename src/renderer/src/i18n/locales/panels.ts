// panels 词典入口：按面板职责拆分到 ./panels/*，此处按原键顺序合并重导出
// 拆分原因：原单文件约 76 KB，中文每字 3 字节，远超 20 KB 文件体积门禁
import { enPanelsBackup, zhPanelsBackup } from './panels/backup'
import { enPanelsBatch, zhPanelsBatch } from './panels/batch'
import { enPanelsDiag, zhPanelsDiag } from './panels/diag'
import { enPanelsFirmware, zhPanelsFirmware } from './panels/firmware'
import {
  enPanelsBundle,
  enPanelsHistory,
  zhPanelsBundle,
  zhPanelsHistory
} from './panels/history'
import { enPanelsProfiles, zhPanelsProfiles } from './panels/profiles'
import { enPanelsTunnel, zhPanelsTunnel } from './panels/tunnel'

export const zhPanels = {
  ...zhPanelsHistory,
  ...zhPanelsTunnel,
  ...zhPanelsBundle,
  ...zhPanelsDiag,
  ...zhPanelsBackup,
  ...zhPanelsBatch,
  ...zhPanelsFirmware,
  ...zhPanelsProfiles
} as const

export const enPanels: Record<keyof typeof zhPanels, string> = {
  ...enPanelsHistory,
  ...enPanelsTunnel,
  ...enPanelsBundle,
  ...enPanelsDiag,
  ...enPanelsBackup,
  ...enPanelsBatch,
  ...enPanelsFirmware,
  ...enPanelsProfiles
}
