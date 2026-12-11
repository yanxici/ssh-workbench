import type * as React from 'react'
import { Rocket, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { TargetBar } from './panel/TargetBar'
import { StepSelectFile, StepUpload } from './panel/StepFileUpload'
import { StepVerify } from './panel/StepVerify'
import { StepUpgrade } from './panel/StepUpgrade'
import { StepReboot } from './panel/StepReboot'

/**
 * 固件升级助手（覆盖主区域）：选择 → 上传 → 校验 → 升级 → 重启等待 → 启动日志。
 * 每一步都有明确的状态与产物，升级命令完全可编辑（兼容各家厂商脚本）。
 * 各步骤卡片拆在 ./panel/ 下，这里只保留外壳与步骤编排。
 */
export function FirmwarePanel(): React.JSX.Element | null {
  const { t } = useI18n()
  const panelOpen = useFirmwareStore((s) => s.panelOpen)

  const close = (): void => useFirmwareStore.setState({ panelOpen: false })
  // 面板按钮上写着「关闭 (Esc)」，这里必须真的响应 Esc
  useOverlayEscape(panelOpen, close)
  if (!panelOpen) return null

  return (
    <div className="panel-shell fixed inset-x-0 z-(--z-panel) flex flex-col bg-app">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
        <Rocket size={14} className="text-accent" />
        <span className="text-xs font-semibold">{t('panel.firmware.title')}</span>
        <span className="text-2xs text-ink-3">{t('panel.firmware.subtitle')}</span>
        <span className="flex-1" />
        <button className="btn-icon" title={t('panel.firmware.closeEsc')} onClick={close}>
          <X size={14} />
        </button>
      </div>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex max-w-[860px] flex-col gap-3">
          <TargetBar />
          <StepSelectFile />
          <StepUpload />
          <StepVerify />
          <StepUpgrade />
          <StepReboot />
        </div>
      </div>
    </div>
  )
}
