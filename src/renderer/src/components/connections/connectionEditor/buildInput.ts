import type { Connection, ConnectionInput, TestConnectionInput } from '@shared/types'
import {
  describeSerialPacing,
  normalizeCharDelayMs,
  normalizeLineDelayMs
} from '@shared/serialTiming'
import { DEFAULT_GROUP } from '@/stores/connection/groupPrefs'
import type { useI18n } from '@/i18n'
import type { FormState } from './formState'

type Translate = ReturnType<typeof useI18n>['t']

/* ---------- 校验与组装：纯函数，不碰 React 状态，方便 hook 与测试复用 ---------- */

export function validateForm(form: FormState, t: Translate): string | null {
  if (!form.name.trim()) return t('conn.ui.editor.errName')

  if (form.kind === 'serial') {
    if (!form.serialPath.trim()) return t('conn.ui.editor.errSerialPath')
    const baud = Number(form.serialBaud)
    if (!Number.isInteger(baud) || baud <= 0) return t('conn.ui.editor.errBaudInt')
    // 上限不是协议要求，只是防手滑（输成 1152000 会 open 失败且报错很难懂）
    if (baud > 4000000) return t('conn.ui.editor.errBaudMax')
    return null
  }

  if (!form.host.trim()) return t('conn.ui.editor.errHost')
  if (!form.username.trim()) return t('conn.ui.editor.errUsername')
  const port = Number(form.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return t('conn.ui.editor.errPort')
  if (form.authType === 'privateKey' && !form.privateKeyPath.trim()) {
    return t('conn.ui.editor.errKeyPath')
  }
  if (form.proxyType !== 'none') {
    if (!form.proxyHost.trim()) return t('conn.ui.editor.errProxyHost')
    const proxyPort = Number(form.proxyPort)
    if (!Number.isInteger(proxyPort) || proxyPort <= 0 || proxyPort > 65535) {
      return t('conn.ui.editor.errProxyPort')
    }
  }
  return null
}

/** 组装代理配置（密码语义：编辑时留空 = 保持已保存的代理密码） */
export function buildProxy(form: FormState, forceClear = false): ConnectionInput['proxy'] {
  if (form.proxyType === 'none') return undefined
  return {
    type: form.proxyType,
    host: form.proxyHost.trim(),
    port: Number(form.proxyPort),
    username: form.proxyUsername.trim() || undefined,
    password: forceClear ? '' : form.proxyPassword === '' ? undefined : form.proxyPassword
  }
}

/**
 * 组装串口配置。
 *
 * 端口身份（sn/pnp）跟着走：只存 COM 号的话，用户换一个 USB 口重插，
 * 或者同一台机器插两台同型号 CH340，下次连接就会连到错的设备上。
 */
export function buildSerial(form: FormState): ConnectionInput['serial'] {
  if (form.kind !== 'serial') return undefined
  return {
    path: form.serialPath.trim(),
    baudRate: Number(form.serialBaud) || 115200,
    dataBits: form.serialDataBits,
    stopBits: form.serialStopBits,
    parity: form.serialParity,
    flowControl: form.serialFlow,
    charset: form.serialCharset,
    newline: form.serialNewline,
    autoReset: form.serialAutoReset,
    // 收敛放在共享模块里：界面允许填错（空串、负数、超出上限），
    // 落库和传输层拿到的一定是合法值
    charDelayMs: normalizeCharDelayMs(form.serialCharDelay),
    lineDelayMs: normalizeLineDelayMs(form.serialLineDelay),
    usbSerialNumber: form.serialSn.trim() || undefined,
    usbPnpId: form.serialPnp.trim() || undefined
  }
}

/*
 * 发送节奏的预览文案。算一次就够 —— 里面两个 normalize 各要跑一遍，
 * 直接写在 JSX 里会为了「判断非空」和「显示」调用两次。
 * 没选端口时不显示：那时整块预览还是占位文案，节奏信息没有落点。
 */
export function pacingPreviewOf(form: FormState): string {
  return form.serialPath.trim()
    ? describeSerialPacing({
        charDelayMs: normalizeCharDelayMs(form.serialCharDelay),
        lineDelayMs: normalizeLineDelayMs(form.serialLineDelay)
      })
    : ''
}

export function buildConnectionInput(
  form: FormState,
  initial: Connection | null,
  forceClearSecret = false,
  asNew = false
): ConnectionInput {
  return {
    id: asNew ? undefined : initial?.id,
    /*
     * 另存为新设备时告诉主进程「凭据从原连接复制一份」。
     * 新记录是新 id，保险箱里没有它的条目，不带这个字段就会出现
     * 「另存并连接」后立刻又要输密码的割裂感。用户本次填了密码时
     * 主进程仍以填写的为准（见 saveConnection 里的优先级）。
     */
    reuseSecretFrom: asNew ? initial?.id : undefined,
    kind: form.kind,
    name: form.name.trim(),
    /*
     * 串口连接也走 Connection 这条记录，但 host/port/username/authType 在
     * types.ts 里是必填（见那里的取舍说明）。串口没有这些概念，统一落空串/0，
     * 主进程 saveConnection 里还会再兜一层，两边都写是为了让这里读起来不困惑。
     */
    host: form.kind === 'serial' ? '' : form.host.trim(),
    port: form.kind === 'serial' ? 0 : Number(form.port),
    username: form.kind === 'serial' ? '' : form.username.trim(),
    authType: form.kind === 'serial' ? 'password' : form.authType,
    privateKeyPath: form.kind === 'serial' ? undefined : form.privateKeyPath.trim() || undefined,
    serial: buildSerial(form),
    group: form.group.trim() || DEFAULT_GROUP,
    tags: form.tags
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean),
    color: form.color || undefined,
    remark: form.remark.trim() || undefined,
    // 密码语义：编辑时留空 = 不修改；'' = 清除
    password: forceClearSecret ? '' : form.password === '' ? undefined : form.password,
    passphrase: forceClearSecret ? '' : form.passphrase === '' ? undefined : form.passphrase,
    proxy: form.kind === 'serial' ? undefined : buildProxy(form, forceClearSecret),
    /*
     * 只写 true，关闭时写 undefined：主进程 saveConnection 对 undefined 的处理是
     * 「不覆盖」以外的显式清空（见那里 base 展开的注释），这里保持同一语义。
     */
    legacyAlgorithms: form.kind === 'serial' ? undefined : form.legacyAlgorithms || undefined,
    forwardAgent: form.kind === 'serial' ? undefined : form.forwardAgent || undefined,
    compression: form.kind === 'serial' ? undefined : form.compression || undefined,
    // 编辑器不编辑跳板链，但保存时必须原样保留，避免"编辑一次就丢"
    proxyJump: form.kind === 'serial' ? undefined : initial?.proxyJump
  }
}

export function buildTestInput(form: FormState, initial: Connection | null): TestConnectionInput {
  return {
    connectionId: initial?.id,
    host: form.host.trim(),
    port: Number(form.port),
    username: form.username.trim(),
    authType: form.authType,
    password: form.password || undefined,
    privateKeyPath: form.privateKeyPath.trim() || undefined,
    passphrase: form.passphrase || undefined,
    proxy: buildProxy(form),
    legacyAlgorithms: form.legacyAlgorithms || undefined,
    forwardAgent: form.forwardAgent || undefined,
    compression: form.compression || undefined
  }
}
