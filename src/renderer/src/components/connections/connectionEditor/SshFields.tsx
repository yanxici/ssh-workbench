import type * as React from 'react'
import { FolderOpen, KeyRound, Loader2, Trash2 } from 'lucide-react'
import { useI18n } from '@/i18n'
import { Field, Segmented, Toggle } from '@/components/ui'
import { AUTH_OPTIONS, PROXY_OPTIONS } from './options'
import type { ConnectionEditorState } from './useConnectionEditor'

/** SSH 专属字段：串口连接不需要主机/端口/账号/认证/代理，它们以空串落库 */
export function SshFields({ s }: { s: ConnectionEditorState }): React.JSX.Element {
  const { t } = useI18n()
  const { form, set } = s

  return (
    <>
      <Field label={t('conn.ui.editor.host')}>
        <input
          className="input selectable"
          value={form.host}
          onChange={(e) => set('host', e.target.value)}
          placeholder={t('conn.ui.editor.hostPlaceholder')}
        />
      </Field>

      <Field label={t('conn.ui.editor.port')}>
        <input
          className="input selectable"
          type="number"
          min={1}
          max={65535}
          value={form.port}
          onChange={(e) => set('port', e.target.value)}
        />
      </Field>

      <Field label={t('conn.ui.editor.username')}>
        <input
          className="input selectable"
          value={form.username}
          onChange={(e) => set('username', e.target.value)}
        />
      </Field>

      <Field label={t('conn.ui.editor.authType')}>
        <Segmented
          value={form.authType}
          onChange={(v) => set('authType', v)}
          options={AUTH_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.labelKey) }))}
        />
      </Field>

      <AuthFields s={s} />

      <Field
        label={t('conn.ui.editor.proxy')}
        hint={t('conn.ui.editor.proxyHint')}
        className="col-span-2"
      >
        <div className="space-y-2">
          <Segmented
            value={form.proxyType}
            onChange={(v) => set('proxyType', v)}
            options={PROXY_OPTIONS.map((opt) => ({
              value: opt.value,
              label: t(opt.labelKey)
            }))}
          />
          {form.proxyType !== 'none' && (
            <div className="grid grid-cols-2 gap-x-3 gap-y-2">
              <input
                className="input selectable"
                value={form.proxyHost}
                onChange={(e) => set('proxyHost', e.target.value)}
                placeholder={t('conn.ui.editor.proxyHostPlaceholder')}
              />
              <input
                className="input selectable font-mono"
                value={form.proxyPort}
                onChange={(e) => set('proxyPort', e.target.value.replace(/[^\d]/g, ''))}
                placeholder={form.proxyType === 'socks5' ? '1080' : '8080'}
              />
              <input
                className="input selectable"
                value={form.proxyUsername}
                onChange={(e) => set('proxyUsername', e.target.value)}
                placeholder={t('conn.ui.editor.proxyUserPlaceholder')}
              />
              <input
                className="input selectable"
                type="password"
                value={form.proxyPassword}
                onChange={(e) => set('proxyPassword', e.target.value)}
                placeholder={t('conn.ui.editor.proxyPassPlaceholder')}
              />
            </div>
          )}
        </div>
      </Field>

      <Field
        label={t('conn.ui.editor.forwardAgent')}
        hint={t('conn.ui.editor.forwardAgentHint')}
        className="col-span-2"
      >
        <div className="flex items-center gap-2 pt-0.5">
          <Toggle
            checked={form.forwardAgent}
            onChange={(v) => set('forwardAgent', v)}
          />
          <span className="font-mono text-2xs text-ink-3">ForwardAgent</span>
        </div>
      </Field>

      <Field
        label={t('conn.ui.editor.compression')}
        hint={t('conn.ui.editor.compressionHint')}
        className="col-span-2"
      >
        <div className="flex items-center gap-2 pt-0.5">
          <Toggle
            checked={form.compression}
            onChange={(v) => set('compression', v)}
          />
          <span className="font-mono text-2xs text-ink-3">zlib@openssh.com</span>
        </div>
      </Field>

      {/*
       * 老设备兼容算法：只在 SSH 分支出现，串口没有算法协商这回事。
       * 说明文案走词表（见 i18n/index.ts），开关本身不带副标题 ——
       * Field 的 hint 已经占了一行，再加一行状态文字只是噪音。
       */}
      <Field
        label={t('conn.legacyAlgo.label')}
        hint={t('conn.legacyAlgo.hint')}
        className="col-span-2"
      >
        <div className="flex items-center gap-2 pt-0.5">
          <Toggle
            checked={form.legacyAlgorithms}
            onChange={(v) => set('legacyAlgorithms', v)}
          />
          <span className="font-mono text-2xs text-ink-3">3des-cbc / group1-sha1</span>
        </div>
      </Field>
    </>
  )
}

/** 认证子表单：密码 / 私钥 / Agent 三选一，按 authType 切换 */
function AuthFields({ s }: { s: ConnectionEditorState }): React.JSX.Element {
  const { t } = useI18n()
  const { form, set, initial, hasSecret, showPassword, picking } = s

  return (
    <>
      {form.authType === 'password' && (
        <>
          <Field
            label={t('conn.ui.editor.password')}
            hint={initial && hasSecret ? t('conn.ui.editor.keepSecretHint') : undefined}
            className="col-span-2"
          >
            <div className="flex gap-1.5">
              <input
                className="input selectable flex-1"
                type={showPassword ? 'text' : 'password'}
                value={form.password}
                onChange={(e) => set('password', e.target.value)}
                placeholder={
                  initial && hasSecret
                    ? t('conn.ui.editor.passwordKeepPlaceholder')
                    : t('conn.ui.editor.passwordPlaceholder')
                }
                autoComplete="new-password"
              />
              <button
                type="button"
                className="btn shrink-0"
                onClick={() => s.setShowPassword((v) => !v)}
              >
                {showPassword ? t('conn.ui.editor.hide') : t('conn.ui.editor.show')}
              </button>
            </div>
          </Field>
          {initial && hasSecret && (
            <button
              type="button"
              className="col-span-2 -mt-2 flex items-center gap-1 self-start text-2xs text-ink-3 transition-colors hover:text-danger"
              onClick={() => void s.clearSecret()}
            >
              <Trash2 size={11} />
              {t('conn.ui.editor.clearSecret')}
            </button>
          )}
        </>
      )}

      {form.authType === 'privateKey' && (
        <>
          <Field
            label={t('conn.ui.editor.keyPath')}
            hint={t('conn.ui.editor.keyPathHint')}
            className="col-span-2"
          >
            <div className="flex gap-2">
              <input
                className="input selectable min-w-0 flex-1 font-mono text-2xs"
                value={form.privateKeyPath}
                onChange={(e) => set('privateKeyPath', e.target.value)}
                placeholder="~/.ssh/id_rsa"
              />
              <button
                type="button"
                className="btn shrink-0"
                onClick={() => void s.pickKey()}
                disabled={picking}
              >
                {picking ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
                {t('conn.ui.editor.pickFile')}
              </button>
            </div>
          </Field>
          <Field
            label={t('conn.ui.editor.passphrase')}
            hint={
              initial && hasSecret
                ? t('conn.ui.editor.keepSecretHint')
                : t('conn.ui.editor.passphraseHintNew')
            }
            className="col-span-2"
          >
            <input
              className="input selectable"
              type="password"
              value={form.passphrase}
              onChange={(e) => set('passphrase', e.target.value)}
              autoComplete="new-password"
            />
          </Field>
        </>
      )}

      {form.authType === 'agent' && (
        <div className="col-span-2 flex items-start gap-2 rounded-lg border border-edge-soft bg-app px-3 py-2.5 text-2xs leading-relaxed text-ink-3">
          <KeyRound size={13} className="mt-0.5 shrink-0" />
          <span>{t('conn.ui.editor.agentHint')}</span>
        </div>
      )}

      {form.authType === 'none' && (
        <div className="col-span-2 flex items-start gap-2 rounded-lg border border-edge-soft bg-app px-3 py-2.5 text-2xs leading-relaxed text-ink-3">
          <KeyRound size={13} className="mt-0.5 shrink-0" />
          <span>{t('conn.ui.editor.noneAuthHint')}</span>
        </div>
      )}
    </>
  )
}
