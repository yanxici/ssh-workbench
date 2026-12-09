import type * as React from 'react'
import { useState } from 'react'
import { Fingerprint, Loader2, RefreshCw, Wrench } from 'lucide-react'
import type { SessionUi } from '@/stores/sessionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { call } from '@/lib/ipc'
import { useConnectionStore } from '@/stores/connectionStore'
import { useToastStore } from '@/stores/toastStore'
import { useI18n } from '@/i18n'

export function ReconnectButton({ sessionId }: { sessionId: string }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <button
      className="btn btn-primary mt-1 h-7 px-3 text-xs"
      onClick={() => useSessionStore.getState().reconnect(sessionId)}
    >
      <RefreshCw size={12} />
      {t('term.view.reconnect')}
      <span className="text-2xs opacity-70">{t('term.view.reconnectHint')}</span>
    </button>
  )
}

/**
 * 指纹冲突时的一键修复：重新探测设备当前指纹 → 写入已知主机 → 重连。
 *
 * 设备重装 / 固件升级后整台设备都连不上，而错误文案里让人去设置里翻记录，
 * 现场太绕；这里直接把动作放在报错的正下方。
 */
export function UpdateHostKeyButton({ session }: { session: SessionUi }): React.JSX.Element | null {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const connection = useConnectionStore((s) =>
    s.connections.find((c) => c.id === session.connectionId)
  )
  if (!connection) return null
  return (
    <button
      className="btn mt-1 h-7 px-3 text-xs"
      disabled={busy}
      title={t('term.view.probeTitle', { host: connection.host, port: connection.port })}
      onClick={() => {
        void (async () => {
          setBusy(true)
          try {
            const probe = await call(
              window.api.knownHosts.probe(connection.host, connection.port),
              {
                errorTitle: t('term.view.probeFailed', {
                  host: connection.host,
                  port: connection.port
                })
              }
            )
            if (!probe) return
            const saved = await call(
              window.api.knownHosts.refresh(
                connection.host,
                connection.port,
                probe.fingerprint,
                true
              ),
              { errorTitle: t('term.view.updateHostKeyFailed') }
            )
            if (!saved) return
            useToastStore.getState().push({
              kind: 'success',
              title: t('term.view.hostKeyUpdated'),
              detail: t('term.view.reconnecting')
            })
            useSessionStore.getState().reconnect(session.id)
          } finally {
            setBusy(false)
          }
        })()
      }}
    >
      {busy ? <Loader2 size={12} className="animate-spin" /> : <Fingerprint size={12} />}
      {t('term.view.updateHostKeyAndReconnect')}
    </button>
  )
}

/**
 * 算法协商失败的一键修复：给这条连接打上 legacyAlgorithms 再重连。
 *
 * 现场遇到的形态是老固件只认 group1-sha1 / 3des-cbc，报错文案却是英文原文，
 * 让人去编辑器里翻开关太绕；这里把动作放在报错正下方，和上面的指纹按钮同款。
 *
 * 凭据必须原样保留：save 的入参里 password / passphrase / 代理密码全部写
 * undefined，交给 saveConnection 的「未提供即保留」语义（这是设计文档
 * Review Focus #2 的硬约束，改成空串就会把用户保存的密码清掉）。
 */
export function EnableLegacyAlgoButton({
  session
}: {
  session: SessionUi
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const connection = useConnectionStore((s) =>
    s.connections.find((c) => c.id === session.connectionId)
  )
  // 已经开过的连接不再显示，避免用户点第二次时困惑
  if (!connection || connection.legacyAlgorithms) return null
  return (
    <button
      className="btn mt-1 h-7 px-3 text-xs"
      disabled={busy}
      title={t('terminal.legacyAlgo.enableAndReconnect')}
      onClick={() => {
        void (async () => {
          setBusy(true)
          try {
            const saved = await useConnectionStore.getState().save({
              ...connection,
              legacyAlgorithms: true,
              password: undefined,
              passphrase: undefined,
              proxy: connection.proxy
                ? { ...connection.proxy, password: undefined }
                : undefined
            })
            if (!saved) return
            useToastStore.getState().push({
              kind: 'success',
              title: t('terminal.legacyAlgo.enabledToast')
            })
            useSessionStore.getState().reconnect(session.id)
          } finally {
            setBusy(false)
          }
        })()
      }}
    >
      {busy ? <Loader2 size={12} className="animate-spin" /> : <Wrench size={12} />}
      {t('terminal.legacyAlgo.enableAndReconnect')}
    </button>
  )
}
