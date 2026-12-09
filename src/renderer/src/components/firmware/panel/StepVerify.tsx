import type * as React from 'react'
import { ShieldCheck } from 'lucide-react'
import { useI18n } from '@/i18n'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { StepCard } from './StepCard'

/** ③ 校验：本地与远端哈希比对 */
export function StepVerify(): React.JSX.Element {
  const { t } = useI18n()
  const uploadedPath = useFirmwareStore((s) => s.uploadedPath)
  const verifying = useFirmwareStore((s) => s.verifying)
  const verify = useFirmwareStore((s) => s.verify)

  return (
    <StepCard
      index={3}
      title={t('panel.firmware.step3Title')}
      hint={t('panel.firmware.step3Hint')}
      status={verify ? (verify.match ? 'done' : 'warn') : verifying ? 'doing' : 'todo'}
    >
      <div className="flex items-center gap-2">
        <button
          className="btn h-7 px-3 text-xs"
          disabled={!uploadedPath || verifying}
          onClick={() => void useFirmwareStore.getState().startVerify()}
        >
          <ShieldCheck size={12} />
          {t('panel.firmware.startVerify')}
        </button>
        {!uploadedPath && (
          <span className="text-2xs text-ink-3">{t('panel.firmware.uploadFirst')}</span>
        )}
      </div>

      {verify && (
        <div className="mt-2 space-y-1 font-mono text-3xs leading-relaxed">
          <div className="text-ink-3">
            {t('panel.firmware.localHash', { algo: verify.algo })}
            <span className="text-ink-2">{verify.localHash}</span>
          </div>
          <div className="text-ink-3">
            {t('panel.firmware.remoteHash', { algo: verify.algo })}
            <span className="text-ink-2">{verify.remoteHash}</span>
          </div>
          <div className={verify.match ? 'text-success' : 'text-danger'}>
            {verify.match ? t('panel.firmware.verifyMatch') : t('panel.firmware.verifyMismatch')}
          </div>
        </div>
      )}
    </StepCard>
  )
}
