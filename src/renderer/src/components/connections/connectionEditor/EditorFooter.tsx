import type * as React from 'react'
import { CheckCircle2, FlaskConical, Loader2, Plug } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import type { ConnectionEditorState } from './useConnectionEditor'

/** 底栏：测试连接 + 测试结果摘要 + 取消 / 另存并连接 / 保存并连接 */
export function EditorFooter({ s }: { s: ConnectionEditorState }): React.JSX.Element {
  const { t } = useI18n()
  const { form, initial, testing, testResult, saving } = s

  return (
    <>
      <div className="mr-auto flex items-center gap-2">
        {/*
         * 串口没有"测试连接"这回事：open 一次端口就等于连上了，
         * 而反复开关端口会触发 DTR 电平变化（接 EN 脚的板子会重启）。
         * 想验就保存后直接连，断开再改。
         */}
        {form.kind === 'ssh' && (
          <button className="btn" onClick={() => void s.runTest()} disabled={testing}>
            {testing ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <FlaskConical size={13} />
            )}
            {t('conn.ui.editor.testBtn')}
          </button>
        )}
        {testResult && (
          <span
            className={cn(
              'flex items-center gap-1 text-2xs',
              testResult.ok ? 'text-success' : 'text-danger'
            )}
          >
            {testResult.ok ? (
              <>
                <CheckCircle2 size={12} />{' '}
                {t('conn.ui.editor.testSuccess', { ms: testResult.durationMs })}
              </>
            ) : (
              <span className="max-w-[300px] truncate">{testResult.error}</span>
            )}
          </span>
        )}
      </div>
      <button className="btn" onClick={s.onClose}>
        {t('conn.ui.cancel')}
      </button>
      {initial && (
        <button
          className="btn"
          title={t('conn.ui.editor.saveAsTitle')}
          onClick={() => void s.submit({ asNew: true, connect: true })}
          disabled={saving}
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Plug size={13} />}
          {t('conn.ui.editor.saveAsBtn')}
        </button>
      )}
      <button
        className="btn btn-primary"
        title={initial ? t('conn.ui.editor.connectTitleEdit') : t('conn.ui.editor.connectTitleNew')}
        onClick={() => void s.submit({ connect: true })}
        disabled={saving}
      >
        {saving ? <Loader2 size={13} className="animate-spin" /> : <Plug size={13} />}
        {t('conn.ui.editor.connectBtn')}
      </button>
    </>
  )
}
