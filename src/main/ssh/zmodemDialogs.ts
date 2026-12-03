import { dialog, type OpenDialogOptions } from 'electron'
import { dialogParent } from '../windowRef'
import { dialogDefaultPath, rememberDialogPick } from '../util/dialogDirs'

const AUTO_DECLINE = process.env.SSHWB_ZMODEM_AUTODECLINE === '1'

function open(options: OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
  const parent = dialogParent()
  return parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)
}

/** 远端 sz 发文件时选一次目录；同一批多文件复用。 */
export async function pickZmodemSaveDirectory(): Promise<string | undefined> {
  if (AUTO_DECLINE) return undefined
  const res = await open({
    title: '选择 ZMODEM 接收目录',
    defaultPath: dialogDefaultPath('folder'),
    properties: ['openDirectory', 'createDirectory']
  })
  const dir = res.canceled ? undefined : res.filePaths[0]
  if (dir) rememberDialogPick('folder', dir, true)
  return dir
}

/** 远端 rz 要收文件时选本地源文件。 */
export async function pickZmodemSendFiles(): Promise<string[] | undefined> {
  if (AUTO_DECLINE) return undefined
  const res = await open({
    title: '选择要通过 ZMODEM 发送的文件',
    defaultPath: dialogDefaultPath('file'),
    properties: ['openFile', 'multiSelections']
  })
  if (res.canceled || res.filePaths.length === 0) return undefined
  rememberDialogPick('file', res.filePaths[0], false)
  return res.filePaths
}
