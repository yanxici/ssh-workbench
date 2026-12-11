import type * as React from 'react'
import { Fingerprint, Loader2 } from 'lucide-react'
import { COLORS } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { Combobox, Field } from '@/components/ui'
import type { ConnectionEditorState } from './useConnectionEditor'

/** 两种连接共用的归档字段：分组 / 标签 / 色标 / 备注 */
export function MetaFields({ s }: { s: ConnectionEditorState }): React.JSX.Element {
  const { t } = useI18n()
  const { form, set, groupOptions } = s

  return (
    <>
      <Field label={t('conn.ui.editor.group')} hint={t('conn.ui.editor.groupHint')}>
        <Combobox
          value={form.group}
          onChange={(v) => set('group', v)}
          options={groupOptions}
          placeholder={t('conn.ui.defaultGroup')}
        />
      </Field>

      <Field label={t('conn.ui.editor.tags')} hint={t('conn.ui.editor.tagsHint')}>
        <input
          className="input selectable"
          value={form.tags}
          onChange={(e) => set('tags', e.target.value)}
          placeholder={t('conn.ui.editor.tagsPlaceholder')}
        />
      </Field>

      <Field label={t('conn.ui.editor.color')} className="col-span-2">
        <div className="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            title={t('conn.ui.editor.noColor')}
            onClick={() => set('color', '')}
            className={cn(
              'flex h-5 w-5 items-center justify-center rounded-full border text-2xs text-ink-3',
              form.color === '' ? 'border-accent text-accent' : 'border-edge'
            )}
          >
            ∅
          </button>
          {COLORS.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => set('color', c)}
              className={cn(
                'h-5 w-5 rounded-full border-2 transition-colors duration-fast hover:border-ink/45 focus-visible:border-accent/70',
                form.color === c ? 'border-ink' : 'border-transparent'
              )}
              style={{ background: c }}
            />
          ))}
        </div>
      </Field>

      <Field label={t('conn.ui.editor.remark')} className="col-span-2">
        <textarea
          className="input scroll-thin h-16 resize-none selectable py-1.5"
          value={form.remark}
          onChange={(e) => set('remark', e.target.value)}
          placeholder={t('conn.ui.editor.remarkPlaceholder')}
        />
      </Field>
    </>
  )
}

/** 测试结果详情：失败时给出指纹不匹配的就地信任入口，成功时可同步当前指纹 */
export function TestResultPanel({ s }: { s: ConnectionEditorState }): React.JSX.Element {
  const { t } = useI18n()
  const { testResult, updatingKey } = s

  return (
    <>
      {testResult && !testResult.ok && (
        <div className="col-span-2 selectable rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-2xs leading-relaxed text-danger">
          <div className="whitespace-pre-line">{testResult.error}</div>
          {testResult.hostKeyMismatch && (
            <div className="mt-2 space-y-1.5 border-t border-danger/20 pt-2">
              <div className="font-mono text-3xs text-ink-3">
                {t('conn.ui.editor.knownKey', {
                  value: testResult.hostKeyMismatch.known ?? t('conn.ui.editor.knownKeyNone')
                })}
              </div>
              <div className="selectable break-all font-mono text-3xs text-ink-2">
                {t('conn.ui.editor.actualKey', { value: testResult.hostKeyMismatch.actual })}
              </div>
              <button
                className="btn h-6 px-2 text-2xs"
                disabled={updatingKey}
                onClick={() => void s.trustCurrentHostKey()}
              >
                {updatingKey ? (
                  <Loader2 size={11} className="animate-spin" />
                ) : (
                  <Fingerprint size={11} />
                )}
                {t('conn.ui.editor.trustHostKey')}
              </button>
            </div>
          )}
        </div>
      )}
      {testResult?.ok && (testResult.banner || testResult.fingerprint) && (
        <div className="col-span-2 selectable space-y-0.5 rounded-lg border border-success/25 bg-success/5 px-3 py-2 font-mono text-2xs leading-relaxed text-ink-3">
          {testResult.banner && <div>{testResult.banner}</div>}
          {testResult.fingerprint && <div>Host key: {testResult.fingerprint}</div>}
          {testResult.fingerprint && (
            <button
              className="mt-1 flex items-center gap-1 font-sans text-2xs text-accent transition-colors hover:text-ink"
              disabled={updatingKey}
              title={t('conn.ui.editor.syncHostKeyTitle')}
              onClick={() => void s.syncCurrentHostKey()}
            >
              {updatingKey ? (
                <Loader2 size={10} className="animate-spin" />
              ) : (
                <Fingerprint size={10} />
              )}
              {t('conn.ui.editor.syncHostKey')}
            </button>
          )}
        </div>
      )}
    </>
  )
}
