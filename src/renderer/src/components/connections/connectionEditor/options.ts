import type {
  AuthType,
  SerialCharset,
  SerialDataBits,
  SerialFlowControl,
  SerialNewline,
  SerialParity,
  SerialStopBits
} from '@shared/types'
import type { I18nKey } from '@/i18n'
import type { FormState } from './formState'

export const AUTH_OPTIONS: Array<{ value: AuthType; labelKey: I18nKey }> = [
  { value: 'password', labelKey: 'conn.ui.editor.auth.password' },
  { value: 'privateKey', labelKey: 'conn.ui.editor.auth.privateKey' },
  { value: 'agent', labelKey: 'conn.ui.editor.auth.agent' },
  { value: 'none', labelKey: 'conn.ui.editor.auth.none' }
]

/** 常用波特率。Console 口绝大多数是 115200 或 9600，其余留着能手输 */
export const BAUD_PRESETS = ['9600', '19200', '38400', '57600', '115200', '230400', '460800', '921600']

/**
 * 串口一键预设。
 *
 * 只有「7628 U-Boot 控制台」这一条，因为它是唯一有明确文档参数的场景：
 * 过道盘点 7628 板子的刷机说明写死了 57600 8N1、无流控、CR 换行。
 * 其余设备没有权威参数，与其猜一堆预设不如让人手填 —— 猜错一个数据位，
 * 现场看到的是乱码，比没预设更难排查。
 */
export const SERIAL_PRESETS: Array<{
  labelKey: I18nKey
  hintKey: I18nKey
  apply: Pick<
    FormState,
    | 'serialBaud'
    | 'serialDataBits'
    | 'serialStopBits'
    | 'serialParity'
    | 'serialFlow'
    | 'serialCharset'
    | 'serialNewline'
  >
}> = [
  {
    labelKey: 'conn.ui.editor.serialPreset.7628.label',
    hintKey: 'conn.ui.editor.serialPreset.7628.hint',
    apply: {
      serialBaud: '57600',
      serialDataBits: 8,
      serialStopBits: 1,
      serialParity: 'none',
      serialFlow: 'none',
      serialCharset: 'utf-8',
      serialNewline: 'cr'
    }
  }
]

export const DATA_BITS_OPTIONS: SerialDataBits[] = [5, 6, 7, 8]

export const STOP_BITS_OPTIONS: Array<{ value: SerialStopBits; label: string }> = [
  { value: 1, label: '1' },
  { value: 1.5, label: '1.5' },
  { value: 2, label: '2' }
]

export const PARITY_OPTIONS: Array<{ value: SerialParity; labelKey: I18nKey }> = [
  { value: 'none', labelKey: 'conn.ui.editor.parity.none' },
  { value: 'even', labelKey: 'conn.ui.editor.parity.even' },
  { value: 'odd', labelKey: 'conn.ui.editor.parity.odd' },
  { value: 'mark', labelKey: 'conn.ui.editor.parity.mark' },
  { value: 'space', labelKey: 'conn.ui.editor.parity.space' }
]

export const FLOW_OPTIONS: Array<{ value: SerialFlowControl; labelKey: I18nKey }> = [
  { value: 'none', labelKey: 'conn.ui.editor.flow.none' },
  { value: 'hardware', labelKey: 'conn.ui.editor.flow.hardware' },
  { value: 'software', labelKey: 'conn.ui.editor.flow.software' }
]

export const CHARSET_OPTIONS: Array<{ value: SerialCharset; label: string }> = [
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'gbk', label: 'GBK' },
  { value: 'gb18030', label: 'GB18030' }
]

export const NEWLINE_OPTIONS: Array<{ value: SerialNewline; label: string; hint: string }> = [
  { value: 'cr', label: 'CR', hint: '\\r' },
  { value: 'lf', label: 'LF', hint: '\\n' },
  { value: 'crlf', label: 'CRLF', hint: '\\r\\n' }
]

export const PROXY_OPTIONS: Array<{ value: FormState['proxyType']; labelKey: I18nKey }> = [
  { value: 'none', labelKey: 'conn.ui.editor.proxy.none' },
  { value: 'socks5', labelKey: 'conn.ui.editor.proxy.socks5' },
  { value: 'http', labelKey: 'conn.ui.editor.proxy.http' }
]
