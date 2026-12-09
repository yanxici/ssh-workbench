import type * as React from 'react'
import { Plug } from 'lucide-react'
import { useI18n } from '@/i18n'
import { Field, Modal, Segmented } from '@/components/ui'
import { EditorFooter } from './connectionEditor/EditorFooter'
import { MetaFields, TestResultPanel } from './connectionEditor/MetaFields'
import { SerialFields } from './connectionEditor/SerialFields'
import { SshFields } from './connectionEditor/SshFields'
import {
  useConnectionEditor,
  type ConnectionEditorProps
} from './connectionEditor/useConnectionEditor'

/**
 * 连接编辑器：新建 / 编辑连接，支持保存前测试连接。
 * 密码语义：留空 = 保持已保存的凭据不变（新建时即为不设置）。
 *
 * 本文件只做编排：状态与动作在 connectionEditor/useConnectionEditor，
 * 校验与组装是 connectionEditor/buildInput 里的纯函数，各表单分区各自成文件。
 */
export function ConnectionEditor(props: ConnectionEditorProps): React.JSX.Element {
  const { open, initial, onClose } = props
  const { t } = useI18n()
  const s = useConnectionEditor(props)
  const { form, set } = s

  const isSsh = form.kind === 'ssh'

  return (
    <Modal
      open={open}
      title={
        initial
          ? form.kind === 'serial'
            ? t('conn.ui.editor.titleEditSerial', { name: initial.name })
            : t('conn.ui.editor.titleEditSsh', { name: initial.name })
          : form.kind === 'serial'
            ? t('conn.ui.editor.titleNewSerial')
            : t('conn.ui.editor.titleNewSsh')
      }
      onClose={onClose}
      width="max-w-xl"
      footer={<EditorFooter s={s} />}
    >
      <div className="grid grid-cols-2 gap-x-3 gap-y-3.5">
        {initial && (
          <div className="col-span-2 flex items-start gap-2 rounded-lg border border-edge-soft bg-app/60 px-3 py-2 text-2xs leading-relaxed text-ink-3">
            <Plug size={12} className="mt-0.5 shrink-0" />
            <span>{t('conn.ui.editor.editTip')}</span>
          </div>
        )}

        <Field label={t('conn.ui.editor.name')} className="col-span-2">
          <input
            className="input selectable"
            value={form.name}
            onChange={(e) => set('name', e.target.value)}
            placeholder={t('conn.ui.editor.namePlaceholder')}
          />
        </Field>

        {/*
         * 连接类型。只在新建时可自由切换：已有连接改了 kind 等于换了台设备，
         * 在编辑器里"顺手改一下"会让原设备的凭据/档案挂到新记录上，
         * 真要从串口改成 SSH，删掉重建更清楚。
         */}
        <Field
          label={t('conn.ui.editor.kind')}
          hint={initial ? t('conn.ui.editor.kindHintEdit') : undefined}
          className="col-span-2"
        >
          <Segmented
            disabled={Boolean(initial)}
            value={form.kind}
            onChange={(v) => set('kind', v)}
            options={[
              { value: 'ssh', label: t('conn.ui.editor.kindSsh') },
              { value: 'serial', label: t('conn.ui.editor.kindSerial') }
            ]}
          />
        </Field>

        {isSsh && <SshFields s={s} />}

        {!isSsh && <SerialFields s={s} />}

        <MetaFields s={s} />

        <TestResultPanel s={s} />
      </div>
    </Modal>
  )
}
