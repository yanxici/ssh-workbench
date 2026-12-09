import type * as React from 'react'
import { Trash2 } from 'lucide-react'
import { useSettingsStore } from '@/stores/settingsStore'
import { useWorkspaceSnapshotStore } from '@/stores/workspaceSnapshotStore'
import { isImeComposing } from '@/lib/ime'
import { useI18n } from '@/i18n'
import { EMPTY_SNAPSHOTS } from './constants'

/**
 * 标签切换面板底部的工作区快照区：保存当前标签组 / 恢复 / 删除。
 *
 * 输入框的文字状态由 TabSwitcher 持有：面板关掉再打开时，
 * 未保存的快照名仍保留（与拆分前一致）。
 */
export function SwitcherSnapshots({
  snapshotName,
  setSnapshotName,
  onRestored
}: {
  snapshotName: string
  setSnapshotName: (name: string) => void
  onRestored: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const snapshots =
    useSettingsStore((s) => s.settings.workspaceSnapshots) ?? EMPTY_SNAPSHOTS
  const restoreSnapshot = useWorkspaceSnapshotStore((s) => s.restore)
  const removeSnapshot = useWorkspaceSnapshotStore((s) => s.remove)
  const saveSnapshot = useWorkspaceSnapshotStore((s) => s.saveCurrent)

  // 原实现外层是恒真的 `snapshots.length >= 0` 守卫：区块始终渲染（空列表时只剩保存行）
  return (
    <div className="mt-1 border-t border-edge-soft pt-1">
      <div className="flex items-center gap-1 px-1 pb-1">
        <input
          value={snapshotName}
          placeholder={t('welcome.snapshot.namePlaceholder')}
          className="input h-6 min-w-0 flex-1 text-2xs"
          onChange={(e) => setSnapshotName(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === 'Enter') {
              e.preventDefault()
              void saveSnapshot(snapshotName).then((ok) => {
                if (ok) setSnapshotName('')
              })
            }
          }}
        />
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          disabled={!snapshotName.trim()}
          onClick={() => {
            void saveSnapshot(snapshotName).then((ok) => {
              if (ok) setSnapshotName('')
            })
          }}
        >
          {t('welcome.snapshot.save')}
        </button>
      </div>
      <div className="px-2 py-1 text-3xs font-semibold uppercase tracking-wider text-ink-3">
        {t('welcome.snapshot.title')}
      </div>
      {snapshots.map((snap) => (
        <div key={snap.id} className="flex h-7 items-center gap-1 rounded-sm px-2">
          <button
            type="button"
            className="min-w-0 flex-1 truncate text-left text-xs text-ink-2 hover:text-ink"
            onClick={() => {
              void restoreSnapshot(snap.id)
              onRestored()
            }}
          >
            {snap.name}
          </button>
          <span className="shrink-0 text-3xs tabular-nums text-ink-3">
            {snap.connectionIds.length}
          </span>
          <button
            type="button"
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-ink-3 hover:bg-hover hover:text-danger"
            title={t('welcome.snapshot.remove')}
            onClick={() => void removeSnapshot(snap.id)}
          >
            <Trash2 size={10} />
          </button>
        </div>
      ))}
    </div>
  )
}
