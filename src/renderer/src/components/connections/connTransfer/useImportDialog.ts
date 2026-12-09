import { useState } from 'react'
import type {
  ConnImportMode,
  ConnImportPreview,
  ExternalImportMode,
  ExternalImportPreview,
  ExternalImportSource
} from '@shared/types'
import { useConnectionStore } from '@/stores/connectionStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { useI18n } from '@/i18n'

/**
 * 导入弹窗的全部状态与动作：两页（本工具备份 / 外部客户端）共用一个 hook，面板只管渲染。
 * 返回类型交给推断并导出为 ImportDialogState，避免手写一份与实现漂移的接口。
 */
export function useImportDialog(onClose: () => void) {
  const { t } = useI18n()
  const load = useConnectionStore((s) => s.load)
  const existingCount = useConnectionStore((s) => s.connections.length)
  const [file, setFile] = useState<{ path: string; encrypted: boolean } | null>(null)
  const [pass, setPass] = useState('')
  const [preview, setPreview] = useState<ConnImportPreview | null>(null)
  const [mode, setMode] = useState<ConnImportMode>('skip')
  // 外部导入不带密码、仅支持合并，与本工具备份模式分开存，避免切换页签时串入 replace
  const [extMode, setExtMode] = useState<ExternalImportMode>('skip')
  const [confirmReplace, setConfirmReplace] = useState(false)
  const [busy, setBusy] = useState(false)
  const [passError, setPassError] = useState<string | null>(null)
  /** 顶部两页：本工具备份 / 其他客户端与 ~/.ssh/config */
  const [page, setPage] = useState<'backup' | 'external'>('backup')
  /** 外部客户端：source 决定用哪个解析器；extPaths 是主进程对话框选过并登记过的路径 */
  const [source, setSource] = useState<ExternalImportSource | null>(null)
  const [extPaths, setExtPaths] = useState<string[]>([])
  const [extPreview, setExtPreview] = useState<ExternalImportPreview | null>(null)
  const [extBusy, setExtBusy] = useState(false)

  /*
   * 打开弹窗不再自动弹文件选择框。
   * 顶部分成两页之后，自动弹框会先把只想导 MobaXterm 的人挡在门外：
   * 取消选择等于关掉整个弹窗，根本走不到外部导入那一页。
   */
  const pickBackupFile = async (): Promise<void> => {
    const res = await call(window.api.conn.importPick(), {
      errorTitle: t('conn.ui.import.readFailed')
    })
    if (!res || res.canceled || !res.path) return
    setFile({ path: res.path, encrypted: Boolean(res.encrypted) })
    if (!res.encrypted) void loadPreview(res.path)
  }

  const loadPreview = async (path: string, passphrase?: string): Promise<void> => {
    setBusy(true)
    setPassError(null)
    const res = await window.api.conn.importPreview(path, passphrase)
    setBusy(false)
    if (res.ok) setPreview(res.data)
    else if (passphrase !== undefined) setPassError(res.error)
    else {
      useToastStore
        .getState()
        .push({ kind: 'error', title: t('conn.ui.import.readFailed'), detail: res.error })
      onClose()
    }
  }

  const apply = async (): Promise<void> => {
    if (!file) return
    setBusy(true)
    const res = await call(
      window.api.conn.importApply(file.path, file.encrypted ? pass : undefined, mode),
      { errorTitle: t('conn.ui.import.failed') }
    )
    setBusy(false)
    if (!res) return
    await load()
    const parts = [
      mode === 'replace'
        ? t('conn.ui.import.partReplaced', { count: res.added })
        : t('conn.ui.import.partAdded', { count: res.added })
    ]
    if (res.updated > 0) parts.push(t('conn.ui.import.partUpdated', { count: res.updated }))
    if (res.skipped > 0) parts.push(t('conn.ui.import.partSkipped', { count: res.skipped }))
    if (res.invalid > 0) parts.push(t('conn.ui.import.partInvalid', { count: res.invalid }))
    const details: string[] = []
    if (res.keysWritten > 0) {
      details.push(t('conn.ui.import.detailKeysWritten', { count: res.keysWritten }))
    }
    if (res.invalidKeys > 0) {
      details.push(t('conn.ui.import.detailInvalidKeys', { count: res.invalidKeys }))
    }
    /*
     * 端口待确认要在导入完成的提示里说清楚：用户以为导入完就能连，
     * 结果点开发现连不上（本机没有那个 COM 号），会以为是导入坏了。
     */
    if (res.pendingPorts > 0) {
      details.push(t('conn.ui.import.detailPendingPorts', { count: res.pendingPorts }))
    }
    useToastStore.getState().push({
      kind: res.pendingPorts > 0 ? 'warning' : 'success',
      title: t('conn.ui.import.done', { summary: parts.join(t('conn.ui.commaSep')) }),
      detail: details.length > 0 ? details.join(t('conn.ui.listSep')) : undefined
    })
    onClose()
  }

  /* ---------- 外部客户端：只读纯文本配置，永不解析各家加密过的密码 ---------- */

  const pickSource = async (next: ExternalImportSource): Promise<void> => {
    setSource(next)
    setExtPaths([])
    setExtPreview(null)
    setExtBusy(true)
    const picked = await call(window.api.conn.extImportPick(next), {
      errorTitle: t('conn.extImport.pickFailed')
    })
    if (!picked || picked.canceled || !picked.paths || picked.paths.length === 0) {
      setExtBusy(false)
      return
    }
    const res = await call(window.api.conn.extImportPreview(next, picked.paths), {
      errorTitle: t('conn.extImport.previewFailed')
    })
    setExtBusy(false)
    if (!res) return
    setExtPaths(picked.paths)
    setExtPreview(res)
  }

  const applyExternal = async (): Promise<void> => {
    if (!source || extPaths.length === 0) return
    setExtBusy(true)
    const res = await call(window.api.conn.extImportApply(source, extPaths, extMode), {
      errorTitle: t('conn.extImport.importFailed')
    })
    setExtBusy(false)
    if (!res) return
    await load()
    useToastStore.getState().push({
      kind: res.added > 0 ? 'success' : 'warning',
      title: t('conn.extImport.done', { added: res.added }),
      detail: t('conn.extImport.doneDetail', {
        updated: res.updated,
        skipped: res.skipped,
        invalid: res.invalid
      })
    })
    onClose()
  }

  const needPass = Boolean(file?.encrypted) && !preview

  return {
    existingCount,
    file,
    pass,
    setPass,
    preview,
    mode,
    setMode,
    extMode,
    setExtMode,
    confirmReplace,
    setConfirmReplace,
    busy,
    passError,
    page,
    setPage,
    source,
    extPreview,
    extBusy,
    needPass,
    pickBackupFile,
    loadPreview,
    apply,
    pickSource,
    applyExternal
  }
}

export type ImportDialogState = ReturnType<typeof useImportDialog>
