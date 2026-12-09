import type * as React from 'react'
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react'
import { describeSerialTarget } from '@shared/serialDisplay'
import { SERIAL_MAX_CHAR_DELAY_MS, SERIAL_MAX_LINE_DELAY_MS } from '@shared/serialTiming'
import { useI18n } from '@/i18n'
import { Combobox, Field, FieldRow, Segmented, Toggle } from '@/components/ui'
import { pacingPreviewOf } from './buildInput'
import {
  BAUD_PRESETS,
  CHARSET_OPTIONS,
  DATA_BITS_OPTIONS,
  FLOW_OPTIONS,
  NEWLINE_OPTIONS,
  PARITY_OPTIONS,
  SERIAL_PRESETS,
  STOP_BITS_OPTIONS
} from './options'
import type { ConnectionEditorState } from './useConnectionEditor'

/** 串口专属字段：只有 Console 救急需要的几个参数，其余 SSH 字段不显示 */
export function SerialFields({ s }: { s: ConnectionEditorState }): React.JSX.Element {
  const { t } = useI18n()
  const { form, set, setForm, initial, ports, portsLoading, portOptions, selectedPort } = s
  const pacingPreview = pacingPreviewOf(form)

  return (
    <>
      <Field
        label={t('conn.ui.editor.serialPort')}
        hint={
          ports.length === 0
            ? portsLoading
              ? t('conn.ui.editor.serialEnumerating')
              : t('conn.ui.editor.serialNone')
            : t('conn.ui.editor.serialCount', { count: ports.length })
        }
        className="col-span-2"
      >
        <div className="flex gap-1.5">
          <Combobox
            value={form.serialPath}
            onChange={s.pickPort}
            options={portOptions}
            placeholder={
              portsLoading
                ? t('conn.ui.editor.serialEnumerating')
                : t('conn.ui.editor.serialPortPlaceholder')
            }
            className="min-w-0 flex-1"
          />
          <button
            type="button"
            className="btn shrink-0"
            onClick={() => void s.loadPorts()}
            disabled={portsLoading}
          >
            {portsLoading ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <RefreshCw size={13} />
            )}
            {t('conn.ui.editor.refresh')}
          </button>
        </div>
      </Field>

      {
        /* 选中端口的身份信息：热插拔后靠它把连接找回同一台设备，值得让人看见 */
      }
      {selectedPort && (
        <div className="col-span-2 -mt-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-3xs text-ink-3">
          {selectedPort.manufacturer && <span>{selectedPort.manufacturer}</span>}
          {selectedPort.serialNumber && <span>SN {selectedPort.serialNumber}</span>}
          {selectedPort.pnpId && <span className="truncate">{selectedPort.pnpId}</span>}
          {!selectedPort.serialNumber && !selectedPort.pnpId && (
            <span className="text-warning">{t('conn.ui.editor.noUsbIdentity')}</span>
          )}
        </div>
      )}

      {/*
       * 端口待确认：导入别人的连接、或设备拔掉后按 USB 身份找不回来时置位。
       * 不说清楚的话，用户点「连接」只会看到一句原生层的 open failed，
       * 完全不知道是端口号对不上。
       */}
      {initial?.serial?.pathPending && (
        <div className="col-span-2 -mt-1 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2">
          <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warning" />
          <div className="text-2xs leading-relaxed text-ink-2">
            {t('conn.ui.editor.pathPendingPrefix')}
            <span className="mx-0.5 font-mono">
              {form.serialPath || t('conn.ui.editor.pathPendingFallback')}
            </span>
            {t('conn.ui.editor.pathPendingSuffix')}
          </div>
        </div>
      )}

      {
        /* 一键套用已知设备的串口参数：省掉"57600 还是 115200"的试错 */
      }
      <div className="col-span-2 -mb-1 flex flex-wrap items-center gap-1.5">
        <span className="text-2xs text-ink-3">{t('conn.ui.editor.presets')}</span>
        {SERIAL_PRESETS.map((preset) => (
          <button
            key={preset.labelKey}
            type="button"
            className="btn h-6 px-2 text-2xs"
            onClick={() => setForm((f) => ({ ...f, ...preset.apply }))}
            title={t('conn.ui.editor.applyPresetTitle', { hint: t(preset.hintKey) })}
          >
            {t(preset.labelKey)}
          </button>
        ))}
        <span className="text-3xs text-ink-3">{t('conn.ui.editor.presetEditableHint')}</span>
      </div>

      {/*
       * 布局：波特率独占一行（hint 长，半栏必折行）；数据位 + 停止位并排（选项都短）；
       * 校验位、流控独占一行 —— 流控标签「硬件 (RTS/CTS)」在半栏里每个按钮只剩 ~86px，
       * 折成两行撑破 h-7 按钮。带 hint 的成对字段用 FieldRow，保证两栏控件对齐。
       */}
      <Field
        label={t('conn.ui.editor.baudRate')}
        hint={t('conn.ui.editor.baudRateHint')}
        className="col-span-2"
      >
        <Combobox
          value={form.serialBaud}
          onChange={(v) => set('serialBaud', v)}
          options={BAUD_PRESETS}
          placeholder="115200"
        />
      </Field>

      <Field label={t('conn.ui.editor.dataBits')}>
        <Segmented
          options={DATA_BITS_OPTIONS.map((bits) => ({ value: bits, label: String(bits) }))}
          value={form.serialDataBits}
          onChange={(v) => set('serialDataBits', v)}
        />
      </Field>

      <Field label={t('conn.ui.editor.stopBits')}>
        <Segmented
          options={STOP_BITS_OPTIONS}
          value={form.serialStopBits}
          onChange={(v) => set('serialStopBits', v)}
        />
      </Field>

      <Field label={t('conn.ui.editor.parity')} className="col-span-2">
        <Segmented
          options={PARITY_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.labelKey) }))}
          value={form.serialParity}
          onChange={(v) => set('serialParity', v)}
        />
      </Field>

      <Field label={t('conn.ui.editor.flowControl')} className="col-span-2">
        <Segmented
          options={FLOW_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.labelKey) }))}
          value={form.serialFlow}
          onChange={(v) => set('serialFlow', v)}
        />
      </Field>

      <FieldRow>
        <Field label={t('editor.encoding')} hint={t('conn.ui.editor.charsetHint')}>
          <Segmented
            options={CHARSET_OPTIONS}
            value={form.serialCharset}
            onChange={(v) => set('serialCharset', v)}
          />
        </Field>

        <Field label={t('conn.ui.editor.newline')} hint={t('conn.ui.editor.newlineHint')}>
          <Segmented
            options={NEWLINE_OPTIONS.map((opt) => ({
              value: opt.value,
              label: opt.label,
              title: opt.hint
            }))}
            value={form.serialNewline}
            onChange={(v) => set('serialNewline', v)}
          />
        </Field>
      </FieldRow>

      <Field
        label={t('conn.ui.editor.autoReset')}
        hint={t('conn.ui.editor.autoResetHint')}
        className="col-span-2"
      >
        <div className="flex items-center gap-2 pt-0.5">
          <Toggle
            checked={form.serialAutoReset}
            onChange={(v) => set('serialAutoReset', v)}
          />
          <span className="text-2xs text-ink-3">
            {form.serialAutoReset
              ? t('conn.ui.editor.autoResetOn')
              : t('conn.ui.editor.autoResetOff')}
          </span>
        </div>
      </Field>

      <FieldRow>
        <Field label={t('conn.ui.editor.charDelay')} hint={t('conn.ui.editor.charDelayHint')}>
          <div className="flex items-center gap-1.5">
            <input
              className="input w-16 text-center"
              type="number"
              min={0}
              max={SERIAL_MAX_CHAR_DELAY_MS}
              step={1}
              value={form.serialCharDelay}
              onChange={(e) => set('serialCharDelay', e.target.value)}
            />
            <span className="text-2xs text-ink-3">ms</span>
          </div>
        </Field>

        <Field label={t('conn.ui.editor.lineDelay')} hint={t('conn.ui.editor.lineDelayHint')}>
          <div className="flex items-center gap-1.5">
            <input
              className="input w-16 text-center"
              type="number"
              min={0}
              max={SERIAL_MAX_LINE_DELAY_MS}
              step={10}
              value={form.serialLineDelay}
              onChange={(e) => set('serialLineDelay', e.target.value)}
            />
            <span className="text-2xs text-ink-3">ms</span>
          </div>
        </Field>
      </FieldRow>

      <div className="col-span-2 rounded-lg border border-edge-soft bg-app/60 px-3 py-2 font-mono text-2xs text-ink-3">
        <div>
          {form.serialPath.trim()
            ? describeSerialTarget({
                path: form.serialPath.trim(),
                baudRate: Number(form.serialBaud) || 115200,
                dataBits: form.serialDataBits,
                stopBits: form.serialStopBits,
                parity: form.serialParity,
                flowControl: form.serialFlow,
                charset: form.serialCharset,
                newline: form.serialNewline
              })
            : t('conn.ui.editor.serialPreviewEmpty')}
        </div>
        {/*
         * 发送节奏是「隐性行为」，标签上看不出来。放在这里让用户保存前
         * 就确认自己确实加上了延迟 —— 否则下次粘贴命令还是被吞。
         */}
        {pacingPreview !== '' && <div className="mt-0.5 text-warning">{pacingPreview}</div>}
      </div>
    </>
  )
}
