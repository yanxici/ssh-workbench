import { app } from 'electron'
import { IPC } from '@shared/ipc'
import type { PickDirOptions } from '@shared/ipcContract'
import { handle } from './handle'
import { listDrives, localDelete, localList, localMkdir, localRename } from '../store/localFs'
import { showOpenDialog } from '../windowRef'
import { dialogStartDir, rememberDialogDir } from '../util/dialogDirs'

/**
 * 通用只读选目录。
 *
 * 刻意不碰 settings：只把结果交回调用方，由调用方决定落到哪个配置项。
 * 上次目录只记在 dialogDirs 的内存里（'pick' 类别），与下载 / 上传的记忆互不干扰。
 */
async function pickDir(opts?: PickDirOptions): Promise<string | null> {
  const title = opts?.title?.trim()
  const res = await showOpenDialog({
    title: title || '选择目录',
    defaultPath: dialogStartDir('pick', opts?.defaultPath),
    properties: ['openDirectory']
  })
  const dir = res.canceled ? undefined : res.filePaths[0]
  if (!dir) return null
  rememberDialogDir('pick', dir)
  return dir
}

/** 本地文件系统（文件管理器左栏） */
export function registerLocalFsIpc(): void {
  handle(IPC.LOCAL_HOME, () => app.getPath('home'))
  handle(IPC.LOCAL_DRIVES, () => listDrives())
  handle(IPC.LOCAL_LIST, (dir: string) => localList(dir))
  handle(IPC.LOCAL_MKDIR, (dir: string, name: string) => localMkdir(dir, name))
  handle(IPC.LOCAL_DELETE, (paths: string[]) => localDelete(paths))
  handle(IPC.LOCAL_RENAME, (from: string, to: string) => localRename(from, to))
  handle(IPC.DIALOG_PICK_DIR, (opts?: PickDirOptions) => pickDir(opts))
}
