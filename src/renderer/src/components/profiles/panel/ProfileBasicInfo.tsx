import type * as React from 'react'
import { useI18n } from '@/i18n'
import { Field } from '@/components/ui'
import type { FormState } from './profileForm'

type SetField = <K extends keyof FormState>(key: K, value: FormState[K]) => void

/** 基本信息卡片：客户 / 项目 / 型号 / SN / 固件 / 联系人 / 工单 / 命令分组 / 备注 */
export function ProfileBasicInfo({
  form,
  set
}: {
  form: FormState
  set: SetField
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="rounded-lg border border-edge-soft bg-panel p-3.5">
      <div className="mb-2.5 text-2xs font-semibold tracking-wide text-ink-3">
        {t('panel.profiles.basicInfo')}
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-3">
        <Field label={t('panel.profiles.fieldCustomer')}>
          <input
            className="input selectable"
            value={form.customerName}
            onChange={(e) => set('customerName', e.target.value)}
            placeholder={t('panel.profiles.fieldCustomerPlaceholder')}
          />
        </Field>
        <Field label={t('panel.profiles.fieldProject')}>
          <input
            className="input selectable"
            value={form.project}
            onChange={(e) => set('project', e.target.value)}
            placeholder={t('panel.profiles.fieldProjectPlaceholder')}
          />
        </Field>
        <Field label={t('panel.profiles.fieldModel')}>
          <input
            className="input selectable"
            value={form.deviceModel}
            onChange={(e) => set('deviceModel', e.target.value)}
            placeholder={t('panel.profiles.fieldModelPlaceholder')}
          />
        </Field>
        <Field label={t('panel.profiles.fieldSn')}>
          <input
            className="input selectable font-mono"
            value={form.sn}
            onChange={(e) => set('sn', e.target.value)}
            placeholder={t('panel.profiles.fieldSnPlaceholder')}
          />
        </Field>
        <Field label={t('panel.profiles.fieldFirmware')}>
          <input
            className="input selectable font-mono"
            value={form.firmwareVersion}
            onChange={(e) => set('firmwareVersion', e.target.value)}
            placeholder={t('panel.profiles.fieldFirmwarePlaceholder')}
          />
        </Field>
        <Field label={t('panel.profiles.fieldContact')}>
          <input
            className="input selectable"
            value={form.contact}
            onChange={(e) => set('contact', e.target.value)}
            placeholder={t('panel.profiles.fieldContactPlaceholder')}
          />
        </Field>
        <Field label={t('panel.profiles.fieldTicket')}>
          <input
            className="input selectable font-mono"
            value={form.ticketNo}
            onChange={(e) => set('ticketNo', e.target.value)}
            placeholder={t('panel.profiles.fieldTicketPlaceholder')}
          />
        </Field>
        <Field
          label={t('panel.profiles.fieldCmdGroup')}
          hint={t('panel.profiles.fieldCmdGroupHint')}
        >
          <input
            className="input selectable"
            value={form.commandGroup}
            onChange={(e) => set('commandGroup', e.target.value)}
            placeholder={t('panel.profiles.fieldCustomerPlaceholder')}
          />
        </Field>
        <Field label={t('panel.profiles.fieldRemark')} className="col-span-2">
          <input
            className="input selectable"
            value={form.remark}
            onChange={(e) => set('remark', e.target.value)}
            placeholder={t('panel.profiles.fieldRemarkPlaceholder')}
          />
        </Field>
      </div>
    </div>
  )
}
