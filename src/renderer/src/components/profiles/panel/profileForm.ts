import type { DeviceProfile, DeviceProfileInput } from '@shared/types'

/** 详情编辑表单：所有可选字段在表单里统一用空串表示「未填」 */
export interface FormState {
  customerName: string
  project: string
  deviceModel: string
  sn: string
  firmwareVersion: string
  contact: string
  ticketNo: string
  commandGroup: string
  remark: string
  connectionIds: string[]
}

export const EMPTY: FormState = {
  customerName: '',
  project: '',
  deviceModel: '',
  sn: '',
  firmwareVersion: '',
  contact: '',
  ticketNo: '',
  commandGroup: '',
  remark: '',
  connectionIds: []
}

export function toForm(p: DeviceProfile | null): FormState {
  if (!p) return EMPTY
  return {
    customerName: p.customerName,
    project: p.project ?? '',
    deviceModel: p.deviceModel ?? '',
    sn: p.sn ?? '',
    firmwareVersion: p.firmwareVersion ?? '',
    contact: p.contact ?? '',
    ticketNo: p.ticketNo ?? '',
    commandGroup: p.commandGroup ?? '',
    remark: p.remark ?? '',
    connectionIds: p.connectionIds
  }
}

export function toInput(form: FormState, id: string | undefined): DeviceProfileInput {
  return {
    id,
    customerName: form.customerName,
    project: form.project,
    deviceModel: form.deviceModel,
    sn: form.sn,
    firmwareVersion: form.firmwareVersion,
    contact: form.contact,
    ticketNo: form.ticketNo,
    commandGroup: form.commandGroup,
    remark: form.remark,
    connectionIds: form.connectionIds
  }
}

/** 档案列表关键字过滤：客户名 / 型号 / SN / 项目任一命中即保留 */
export function filterProfiles(profiles: DeviceProfile[], keyword: string): DeviceProfile[] {
  const kw = keyword.trim().toLowerCase()
  return kw
    ? profiles.filter(
        (p) =>
          p.customerName.toLowerCase().includes(kw) ||
          (p.deviceModel ?? '').toLowerCase().includes(kw) ||
          (p.sn ?? '').toLowerCase().includes(kw) ||
          (p.project ?? '').toLowerCase().includes(kw)
      )
    : profiles
}
