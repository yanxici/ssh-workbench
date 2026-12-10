import type * as React from 'react'
import { useState } from 'react'
import type { SessionUi } from '@/stores/sessionStore'
import { terminalRegistry } from '@/stores/sessionStore'
import { useCwdStore } from '@/stores/cwdStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import {
  countDraggedFiles,
  decideDropAction,
  formatLocalDropPaths,
  type DropAction
} from '@/lib/terminalDrop'
import { resolveUploadDir } from '@/lib/uploadDir'
import { invalidateDir } from '@/lib/dirCache'
import { useI18n } from '@/i18n'

export interface DropHint {
  action: DropAction
  files: number
  dir: string
}

type DivDragEvent = React.DragEvent<HTMLDivElement>

export interface TerminalDrop {
  dropHint: DropHint | null
  onDragOver: (e: DivDragEvent) => void
  onDragLeave: (e: DivDragEvent) => void
  onDrop: (e: DivDragEvent) => void
}

/**
 * 把拖进来的若干条路径交给主进程上传（trzsz）。不传 paths 时由主进程弹选择框。
 *
 * 路径必须用 webUtils.getPathForFile 取（Electron 32 起 File.path 已移除），
 * 而且要在渲染进程侧取 —— 主进程拿到的 File 不是同一个对象。
 * 文件内容一个字节都不进 IPC：主进程按路径自己 readFile。
 */
export function startTrzszUpload(sessionId: string, errorTitle: string, paths?: string[]): void {
  if (paths && paths.length === 0) return
  void call(
    paths ? window.api.trzsz.upload(sessionId, paths) : window.api.trzsz.upload(sessionId),
    {
      errorTitle
    }
  )
}

function dropPaths(e: DivDragEvent): string[] {
  const files = Array.from(e.dataTransfer?.files ?? [])
  return files.map((f) => window.api.filePathOf(f)).filter((p) => Boolean(p))
}

/**
 * P1-1 拖放上传：默认 SFTP 直传当前目录，Alt 临时切 trzsz。
 *
 * 只拦带文件的拖拽：拖常用命令进来是另一条链路（App.tsx 的
 * handleTerminalDragOver），那边靠 dataTransfer.types 区分，
 * 这里用 files.length 区分，互不干扰。stopPropagation 是必要的 ——
 * 否则同一个 drop 也会被工作区那层的命令处理器看到。
 *
 * 命令拖拽的 files.length 恒为 0，所以 decideDropAction 的 fileCount
 * 判据把它挡在第一步 —— 不会出现「拖一条命令进来弹出上传提示」。
 */
export function useTerminalDrop(session: SessionUi): TerminalDrop {
  const sessionId = session.id
  const { t } = useI18n()
  const dropCwd = useCwdStore((s) => s.path[sessionId] ?? '')
  const dropUploadMode = useSettingsStore((s) => s.settings.terminal.dropUploadMode)

  /**
   * 拖放时提示条的状态。
   *
   * 拖拽过程里 dragOver 会以每秒几十次的频率触发，所以只在 action / 目标目录
   * 真正变化时才 setState —— 否则 React 会把整棵终端树重渲染几十遍。
   */
  const [dropHint, setDropHint] = useState<DropHint | null>(null)

  const resolveDropAction = (e: DivDragEvent, fileCount: number): DropAction =>
    decideDropAction({
      kind: session.kind ?? 'ssh',
      status: session.status,
      fileCount,
      prefMode: dropUploadMode ?? 'sftp',
      altKey: e.altKey
    })

  /**
   * SFTP 直传：目标目录取终端 cwd。
   *
   * cwd 可能还没被 OSC7 报上来（刚连上、或远端 shell 不报），这时才退到
   * resolveUploadDir（记住的上次目录 → home）。宁可多发一次 home 查询，
   * 也不要默认往 '/' 上传 —— 那是最容易把文件丢到找不着的地方的做法。
   *
   * keepRoot: true 与 SFTP 面板拖放保持一致：拖一个文件夹进来时保留它本身
   * 那一层目录名，否则多个文件会被摊平到 cwd 里混在一起。
   */
  const uploadViaSftp = async (paths: string[]): Promise<void> => {
    const target = dropCwd || (await resolveUploadDir(sessionId))
    if (!target) {
      useToastStore.getState().push({ kind: 'error', title: t('terminal.drop.error') })
      return
    }
    const done = await call(window.api.sftp.upload(sessionId, paths, target, { keepRoot: true }), {
      silent: true
    })
    if (!done) {
      useToastStore.getState().push({ kind: 'error', title: t('terminal.drop.error') })
      return
    }
    /* 传完立刻让目录缓存失效：不失效的话用户在文件面板里看到的还是旧列表 */
    invalidateDir(sessionId, target)
    useToastStore.getState().push({
      kind: 'success',
      title: t('terminal.drop.done', { count: done.length, dir: target })
    })
  }

  const runDropAction = (action: DropAction, paths: string[]): void => {
    if (action === 'trzsz') startTrzszUpload(sessionId, t('term.view.trzszUploadFailed'), paths)
    else if (action === 'sftp') void uploadViaSftp(paths)
    else if (action === 'paste') pasteLocalPaths(paths)
  }

  /*
   * 本地终端：走 term.paste 而不是直接 session.write —— 这样和手动粘贴同一条链路，
   * 开了 bracketed paste 的 shell 不会把路径里的特殊字符当按键执行，同步输入也照常生效。
   */
  const pasteLocalPaths = (paths: string[]): void => {
    const text = formatLocalDropPaths(paths)
    if (!text) return
    const entry = terminalRegistry.get(sessionId)
    entry?.term.paste(text)
    entry?.term.focus()
  }

  const onDragOver = (e: DivDragEvent): void => {
    /* 不能用 e.dataTransfer.files.length：Windows 在未落下时它是保护模式，恒为 0 */
    const fileCount = countDraggedFiles(e.dataTransfer)
    const action = resolveDropAction(e, fileCount)
    if (action === 'ignore') {
      if (dropHint) setDropHint(null)
      return
    }
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'copy'
    /* 粘路径不需要「松开即上传到 xx」的遮罩：那句文案对本地终端是错的 */
    if (action === 'paste') {
      if (dropHint) setDropHint(null)
      return
    }
    setDropHint((prev) =>
      prev && prev.action === action && prev.files === fileCount && prev.dir === dropCwd
        ? prev
        : { action, files: fileCount, dir: dropCwd }
    )
  }

  /*
   * 只在真正离开这个容器时才收提示层。
   * dragleave 会随光标进出每个子元素各冒泡一次，不判 relatedTarget
   * 是否仍在容器内的话，鼠标划过 xterm 的 canvas / 覆盖层本身就会闪一下。
   */
  const onDragLeave = (e: DivDragEvent): void => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    if (dropHint) setDropHint(null)
  }

  const onDrop = (e: DivDragEvent): void => {
    /* drop 阶段 files 已填好，但仍走同一个计数函数：两条路径只有一个真相 */
    const action = resolveDropAction(e, countDraggedFiles(e.dataTransfer))
    setDropHint(null)
    if (action === 'ignore') return
    const paths = dropPaths(e)
    if (paths.length === 0) return
    e.preventDefault()
    e.stopPropagation()
    runDropAction(action, paths)
  }

  return { dropHint, onDragOver, onDragLeave, onDrop }
}
