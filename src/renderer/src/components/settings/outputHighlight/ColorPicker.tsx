import type * as React from 'react'
import { useI18n } from '@/i18n'
import { sanitizeColor } from '@/lib/highlight'

/** 颜色选择器：留空 = 不改这一项；清空按钮把值删掉（undefined），而不是写成黑色 */
export function ColorPicker({
  value,
  title,
  onChange
}: {
  value: string | undefined
  title: string
  onChange: (v: string | undefined) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const valid = sanitizeColor(value)
  return (
    <label
      className="relative flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-sm border border-edge"
      title={
        valid
          ? t('settings.ext.highlight.colorSet', { title, color: valid })
          : t('settings.ext.highlight.colorUnset', { title })
      }
      onContextMenu={(e) => {
        e.preventDefault()
        onChange(undefined)
      }}
      style={valid ? { backgroundColor: valid } : undefined}
    >
      {!valid && <span className="text-2xs text-ink-3">–</span>}
      {/*
       * Chromium renders input[type=color] as a replaced element with an intrinsic
       * width (about 50px); absolute inset-0 alone does not shrink it into the 24x24
       * label, so the invisible hit area spilled over the neighbouring swatch and the
       * delete button. Explicit w-full h-full plus overflow-hidden on the label fix it.
       */}
      <input
        type="color"
        className="absolute inset-0 h-full w-full min-w-0 cursor-pointer border-0 p-0 opacity-0"
        value={valid ?? '#808080'}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  )
}
