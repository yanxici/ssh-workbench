import { enCommands } from './locales/commands'
import { enCommon } from './locales/common'
import { enConnections } from './locales/connections'
import { enFiles } from './locales/files'
import { enPanels } from './locales/panels'
import { enSettings } from './locales/settings'
import { enTerminal } from './locales/terminal'
import type { I18nKey } from './core'

/**
 * 英文全量词典：独立动态 chunk，仅在切换到英文或启动语言为 en 时按需加载，
 * 避免默认中文首屏解析并求值整份英文文案（约百 KB 级）。
 */
export const enDict: Record<I18nKey, string> = {
  ...enSettings,
  ...enCommon,
  ...enConnections,
  ...enTerminal,
  ...enFiles,
  ...enCommands,
  ...enPanels
}
