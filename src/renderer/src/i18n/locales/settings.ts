// settings 词典入口：按设置页职责拆分到 ./settings/*，此处按原键顺序合并重导出
// 拆分原因：原单文件约 66 KB，中文每字 3 字节，远超 20 KB 文件体积门禁
import { enSettingsEditor, zhSettingsEditor } from './settings/editor'
import { enSettingsExtBehavior, zhSettingsExtBehavior } from './settings/extBehavior'
import { enSettingsExtHighlight, zhSettingsExtHighlight } from './settings/extHighlight'
import { enSettingsExtUpdate, zhSettingsExtUpdate } from './settings/extUpdate'
import { enSettingsGeneral, zhSettingsGeneral } from './settings/general'
import { enSettingsUpdateChannel, zhSettingsUpdateChannel } from './settings/updateChannel'
import { enSettingsWelcome, zhSettingsWelcome } from './settings/welcome'

export const zhSettings = {
  ...zhSettingsGeneral,
  ...zhSettingsEditor,
  ...zhSettingsWelcome,
  ...zhSettingsExtBehavior,
  ...zhSettingsExtHighlight,
  ...zhSettingsExtUpdate,
  ...zhSettingsUpdateChannel
} as const

export const enSettings: Record<keyof typeof zhSettings, string> = {
  ...enSettingsGeneral,
  ...enSettingsEditor,
  ...enSettingsWelcome,
  ...enSettingsExtBehavior,
  ...enSettingsExtHighlight,
  ...enSettingsExtUpdate,
  ...enSettingsUpdateChannel
}
