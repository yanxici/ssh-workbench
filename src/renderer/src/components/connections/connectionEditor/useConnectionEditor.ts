import { useEffect, useState } from 'react'
import type {
  Connection,
  ConnectionInput,
  SerialPortInfo,
  TestConnectionResult
} from '@shared/types'
import { useConnectionStore } from '@/stores/connectionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { useI18n } from '@/i18n'
import { EMPTY, formFromConnection, formFromPreset, type FormState, type SetField } from './formState'
import { buildConnectionInput, buildTestInput, validateForm } from './buildInput'

export interface ConnectionEditorProps {
  open: boolean
  initial: Connection | null
  preset?: Partial<ConnectionInput>
  onClose: () => void
}

/**
 * 编辑器的状态、副作用与全部动作（保存 / 测试 / 清凭据 / 主机指纹 / 选私钥 / 串口枚举）。
 * 视图分区只读这里返回的对象，不自己持有状态 —— 拆文件不改变任何时序。
 */
export function useConnectionEditor({ open, initial, preset, onClose }: ConnectionEditorProps) {
  const save = useConnectionStore((s) => s.save)
  const connections = useConnectionStore((s) => s.connections)
  const { t } = useI18n()

  const [form, setForm] = useState<FormState>(EMPTY)
  const [showPassword, setShowPassword] = useState(false)
  const [hasSecret, setHasSecret] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null)
  const [saving, setSaving] = useState(false)
  /** 正在更新主机指纹 */
  const [updatingKey, setUpdatingKey] = useState(false)

  /* ---------- 串口端口列表 ---------- */
  /**
   * 端口列表不缓存在 store 里，每次打开编辑器现取。
   * USB 转串口随时可能被拔掉或换口，缓存一份旧列表只会让人选到已消失的端口。
   * 插拔变化另走 window.api.on.serialPorts 推送（这里也订阅，面板开着时自动更新）。
   */
  const [ports, setPorts] = useState<SerialPortInfo[]>([])
  const [portsLoading, setPortsLoading] = useState(false)

  const loadPorts = async (): Promise<void> => {
    setPortsLoading(true)
    const list = await call(window.api.serial.list(), { silent: true })
    setPortsLoading(false)
    if (list) setPorts(list)
  }

  /* ---------- 打开时初始化 ---------- */
  useEffect(() => {
    if (!open) return
    setTestResult(null)
    setShowPassword(false)
    setSaving(false)

    if (initial) {
      setForm(formFromConnection(initial))
      void call(window.api.conn.hasSecret(initial.id), { silent: true }).then((has) =>
        setHasSecret(has ?? false)
      )
    } else {
      setForm(formFromPreset(preset))
      setHasSecret(false)
    }
    void loadPorts()
  }, [open, initial, preset])

  /*
   * 面板开着时跟随热插拔：插上设备立刻出现在下拉里，拔掉就消失。
   * 只更新列表、不动 form.serialPath —— 用户正在填的表单不该被外部事件改写。
   */
  useEffect(() => {
    if (!open) return
    const off = window.api.on.serialPorts((list) => setPorts(list))
    return off
  }, [open])

  const set: SetField = (key, value) => setForm((f) => ({ ...f, [key]: value }))

  /** 从本地选择私钥：主进程校验格式并复制到应用数据目录，回填路径 */
  const [picking, setPicking] = useState(false)
  const pickKey = async (): Promise<void> => {
    setPicking(true)
    const res = await call(window.api.conn.pickPrivateKey(), {
      errorTitle: t('conn.ui.editor.pickKeyFailed')
    })
    setPicking(false)
    if (!res || res.canceled || !res.path) return
    set('privateKeyPath', res.path)
    setTestResult(null)
    useToastStore.getState().push({
      kind: 'success',
      title: t('conn.ui.editor.keyImported', { type: res.type ?? '' }),
      detail: res.encrypted ? t('conn.ui.editor.keyEncrypted') : t('conn.ui.editor.keyUnencrypted')
    })
  }

  const validate = (): string | null => validateForm(form, t)

  const buildInput = (forceClearSecret = false, asNew = false): ConnectionInput =>
    buildConnectionInput(form, initial, forceClearSecret, asNew)

  /**
   * 保存并可选地立即发起连接。
   * - asNew：忽略 initial.id，落库为一条新连接（原连接不受影响，凭据也独立保存）
   * - connect：保存成功后直接打开会话；新建的会话标签用表单里的名称
   */
  const submit = async (opts: { asNew?: boolean; connect?: boolean } = {}): Promise<void> => {
    const { asNew = false, connect = false } = opts
    const problem = validate()
    if (problem) {
      useToastStore.getState().push({ kind: 'warning', title: problem })
      return
    }
    if (asNew) {
      const sameName = connections.some(
        (c) => c.name === form.name.trim() && c.id !== initial?.id
      )
      if (sameName) {
        const ok = window.confirm(
          t('conn.ui.editor.saveAsConfirm', { name: form.name.trim() })
        )
        if (!ok) return
      }
    }

    setSaving(true)
    const saved = await save(buildInput(false, asNew))
    setSaving(false)
    if (!saved) return

    if (connect) {
      useSessionStore.getState().open({
        id: saved.id,
        name: saved.name,
        host: saved.host,
        username: saved.username,
        kind: saved.kind,
        serial: saved.serial
      })
      useToastStore.getState().push({
        kind: 'success',
        title: asNew
          ? t('conn.ui.editor.savedAsAndConnect', { name: saved.name })
          : t('conn.ui.editor.connectingTo', { name: saved.name }),
        detail: asNew
          ? t('conn.ui.editor.originUnchanged', { name: initial?.name ?? '' }) +
            (hasSecret ? t('conn.ui.editor.secretReused') : '')
          : undefined
      })
      onClose()
      return
    }

    useToastStore.getState().push({
      kind: 'success',
      title:
        initial && !asNew
          ? t('conn.ui.editor.updated', { name: saved.name })
          : t('conn.ui.editor.created', { name: saved.name })
    })
    onClose()
  }

  const clearSecret = async (): Promise<void> => {
    if (!initial) return
    /*
     * 清凭据也是一次落库，必须先过校验。
     * 旧实现不校验就写：表单里主机被清空、端口填错时，点「清除凭据」会
     * 静默失败或存进一条坏记录。
     * 而且旧实现用 buildInput(true)，第一参会让 buildProxy 也把代理密码清掉 ——
     * 按钮只承诺清登录凭据，不能顺手带走代理密码。这里按正常规则组装，
     * 再单独把 password/passphrase 置为 ''（'' 的语义就是清除）。
     */
    const problem = validate()
    if (problem) {
      useToastStore.getState().push({ kind: 'warning', title: problem })
      return
    }
    const input = buildInput()
    input.password = ''
    input.passphrase = ''
    const saved = await save(input)
    if (saved) {
      setHasSecret(false)
      set('password', '')
      set('passphrase', '')
      useToastStore.getState().push({
        kind: 'success',
        title: t('conn.ui.editor.secretCleared')
      })
    }
  }

  /* ---------- 测试连接 ---------- */
  const runTest = async (): Promise<void> => {
    const problem = validate()
    if (problem) {
      useToastStore.getState().push({ kind: 'warning', title: problem })
      return
    }
    setTesting(true)
    setTestResult(null)
    const res = await call(window.api.conn.test(buildTestInput(form, initial)), {
      errorTitle: t('conn.ui.editor.testError')
    })
    if (res) setTestResult(res)
    setTesting(false)
  }

  /**
   * 就地把「设备当前指纹」写入已知主机记录，然后自动重测一次。
   * 设备重装 / 固件升级后的标准动作，用户不必再去设置里翻。
   */
  const trustCurrentHostKey = async (): Promise<void> => {
    const mismatch = testResult?.hostKeyMismatch
    if (!mismatch) return
    setUpdatingKey(true)
    try {
      const saved = await call(
        window.api.knownHosts.refresh(form.host.trim(), Number(form.port), mismatch.actual, true),
        { errorTitle: t('conn.ui.editor.updateHostKeyFailed') }
      )
      if (!saved) return
      useToastStore.getState().push({
        kind: 'success',
        title: t('conn.ui.editor.hostKeyUpdated'),
        detail: t('conn.ui.editor.hostKeyNextHint', { fp: mismatch.actual.slice(0, 24) })
      })
      await runTest()
    } finally {
      setUpdatingKey(false)
    }
  }

  /** 测试通过后，把「设备当前指纹」同步进本地记录（设备换过 key 时用） */
  const syncCurrentHostKey = async (): Promise<void> => {
    const fp = testResult?.fingerprint
    if (!fp) return
    setUpdatingKey(true)
    try {
      const saved = await call(
        window.api.knownHosts.refresh(form.host.trim(), Number(form.port), fp, true),
        { errorTitle: t('conn.ui.editor.updateHostKeyFailed') }
      )
      if (saved) {
        useToastStore.getState().push({
          kind: 'success',
          title: t('conn.ui.editor.hostKeySynced')
        })
      }
    } finally {
      setUpdatingKey(false)
    }
  }

  const groupOptions = [...new Set(connections.map((c) => c.group).filter(Boolean))]

  /*
   * 端口下拉的选项串：`COM3`，能带上厂商名就带上（`COM3 · Silicon Labs CP210x`）。
   * 用户选完后 pickPort 再从同一份 ports 里反查身份，所以选项串必须是能唯一
   * 反解的形式 —— 用 path 做前缀正好。
   */
  const portOptions = ports.map((p) =>
    p.manufacturer ? `${p.path} · ${p.manufacturer}` : p.path
  )

  /** 当前选中端口对应的完整信息（拿 manufacturer / sn / pnpId 用） */
  const selectedPort = ports.find((p) => p.path === form.serialPath)

  /**
   * 选中端口：路径 + USB 身份一起写进表单。
   *
   * 只存 path 的话，用户把线换到另一个 USB 口（COM3 → COM7）再插回来，
   * 或者同型号两台设备同时插着，下次连接就会连错设备。
   * 身份三级退化（serialNumber → pnpId → COM 号）见 serialResolve.ts。
   */
  const pickPort = (value: string): void => {
    const path = value.split(' · ')[0].trim()
    const hit = ports.find((p) => p.path === path)
    setForm((f) => ({
      ...f,
      serialPath: path,
      serialSn: hit?.serialNumber ?? '',
      serialPnp: hit?.pnpId ?? ''
    }))
  }

  return {
    initial,
    onClose,
    form,
    setForm,
    set,
    showPassword,
    setShowPassword,
    hasSecret,
    testing,
    testResult,
    saving,
    updatingKey,
    ports,
    portsLoading,
    loadPorts,
    picking,
    pickKey,
    submit,
    clearSecret,
    runTest,
    trustCurrentHostKey,
    syncCurrentHostKey,
    groupOptions,
    portOptions,
    selectedPort,
    pickPort
  }
}

export type ConnectionEditorState = ReturnType<typeof useConnectionEditor>
