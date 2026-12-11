import type * as React from 'react'
import { useEffect } from 'react'
import { BookUser, Plus, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { EmptyState } from '@/components/ui'
import { useProfileStore } from '@/stores/profileStore'
import { useDiagStore } from '@/stores/diagStore'
import { ProfileList } from './panel/ProfileList'
import { ProfileDetail } from './panel/ProfileDetail'

/**
 * 客户 / 设备档案面板（覆盖主区域）。
 * 左侧档案列表；右侧详情：基本信息编辑 + 关联连接 + 该客户诊断报告 + 常用命令分组。
 * 列表与详情的实现拆在 ./panel/ 下，这里只保留外壳与开关。
 */
export function ProfilesPanel(): React.JSX.Element | null {
  const { t } = useI18n()
  const panelOpen = useProfileStore((s) => s.panelOpen)
  const profiles = useProfileStore((s) => s.profiles)
  const keyword = useProfileStore((s) => s.keyword)
  const selectedId = useProfileStore((s) => s.selectedId)

  // 打开时确保报告列表可用（用于「该客户的诊断报告」）
  useEffect(() => {
    if (panelOpen) void useDiagStore.getState().loadReports()
  }, [panelOpen])

  const close = (): void => useProfileStore.setState({ panelOpen: false })
  // 面板按钮上写着「关闭 (Esc)」，这里必须真的响应 Esc
  useOverlayEscape(panelOpen, close)
  if (!panelOpen) return null

  const selected = profiles.find((p) => p.id === selectedId) ?? null

  const createNew = (): void => {
    useProfileStore.getState().select('__new__')
  }

  return (
    <div className="panel-shell fixed inset-x-0 z-(--z-panel) flex flex-col bg-app">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
        <BookUser size={14} className="text-accent" />
        <span className="text-xs font-semibold">{t('panel.profiles.title')}</span>
        <span className="text-2xs text-ink-3">
          {t('panel.profiles.count', { count: profiles.length })}
        </span>
        <span className="flex-1" />
        <button className="btn h-7 px-3 text-xs" onClick={createNew}>
          <Plus size={12} />
          {t('panel.profiles.newBtn')}
        </button>
        <button className="btn-icon" title={t('panel.profiles.closeEsc')} onClick={close}>
          <X size={14} />
        </button>
      </div>

      <div className="flex min-h-0 flex-1">
        <ProfileList profiles={profiles} keyword={keyword} selectedId={selectedId} />

        <div className="min-w-0 flex-1">
          {selectedId === '__new__' || selected ? (
            <ProfileDetail
              key={selected?.id ?? '__new__'}
              profile={selected}
              // 保存成功后 store 已把选中态切到该档案，父组件 key 变化会以新数据重建详情
              onDone={() => undefined}
            />
          ) : (
            <EmptyState
              icon={<BookUser size={30} />}
              title={t('panel.profiles.emptyDetailTitle')}
              hint={t('panel.profiles.emptyDetailHint')}
            />
          )}
        </div>
      </div>
    </div>
  )
}
