import { promises as fs } from 'node:fs'
import { IPC } from '@shared/ipc'
import type { CommandInput, HistoryFilter } from '@shared/types'
import { showOpenDialog, showSaveDialog } from '../windowRef'
import { dialogDefaultPath, rememberDialogPick } from '../util/dialogDirs'
import { handle } from './handle'
import {
  addHistory,
  clearHistory,
  deleteCommand,
  deleteCommandGroup,
  exportCommands,
  importCommands,
  listCommands,
  listHistory,
  renameCommandGroup,
  reorderCommands,
  saveCommand,
  touchCommand
} from '../store/repository'

const MAX_IMPORT_BYTES = 5 * 1024 * 1024

/** 常用命令 + 命令历史（含导入导出） */
export function registerCommandIpc(): void {
  handle(IPC.CMD_LIST, () => listCommands())
  handle(IPC.CMD_SAVE, (input: CommandInput) => saveCommand(input))
  handle(IPC.CMD_DELETE, (id: string) => deleteCommand(id))
  handle(IPC.CMD_REORDER, (ids: string[]) => reorderCommands(ids))
  handle(IPC.CMD_RENAME_GROUP, (from: string, to: string) => renameCommandGroup(from, to))
  handle(IPC.CMD_DELETE_GROUP, (group: string) => deleteCommandGroup(group))
  handle(IPC.CMD_TOUCH, (id: string) => touchCommand(id))

  handle(IPC.CMD_IMPORT, async (mode: 'merge' | 'replace' = 'merge') => {
    if (mode !== 'merge' && mode !== 'replace') throw new Error('导入模式无效')
    const res = await showOpenDialog({
      title: '导入常用命令',
      defaultPath: dialogDefaultPath('file'),
      filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true, imported: 0, skipped: 0 }
    }
    rememberDialogPick('file', res.filePaths[0], false)
    const st = await fs.stat(res.filePaths[0])
    if (st.size > MAX_IMPORT_BYTES) {
      throw new Error('导入文件超过 5 MB 上限，请拆分后再导入')
    }
    // 去掉 UTF-8 BOM：PowerShell 导出的 JSON 常带 BOM，直接 JSON.parse 会报错
    const raw = (await fs.readFile(res.filePaths[0], 'utf-8')).replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as unknown
    const list = Array.isArray(parsed) ? parsed : (parsed as { commands?: unknown })?.commands
    const result = await importCommands(list, mode)
    return { canceled: false, ...result, path: res.filePaths[0] }
  })

  handle(IPC.CMD_EXPORT, async () => {
    const cmds = await exportCommands()
    const stamp = new Date().toISOString().slice(0, 10)
    const res = await showSaveDialog({
      title: '导出常用命令',
      defaultPath: dialogDefaultPath('file', `portix-commands-${stamp}.json`),
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return { canceled: true, count: 0 }
    rememberDialogPick('file', res.filePath, false)
    await fs.writeFile(
      res.filePath,
      JSON.stringify({ version: 1, exportedAt: Date.now(), commands: cmds }, null, 2),
      'utf-8'
    )
    return { canceled: false, path: res.filePath, count: cmds.length }
  })

  handle(IPC.HIST_LIST, (filter?: HistoryFilter) => listHistory(filter))
  handle(IPC.HIST_ADD, (entry: Parameters<typeof addHistory>[0]) => addHistory(entry))
  handle(IPC.HIST_CLEAR, (connectionId?: string) => clearHistory(connectionId))
}
