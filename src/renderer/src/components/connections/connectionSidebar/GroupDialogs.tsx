import type * as React from 'react'
import { DEFAULT_GROUP } from '@/stores/connection/groupPrefs'
import { useToastStore } from '@/stores/toastStore'
import { useI18n } from '@/i18n'
import { ConfirmDialog, Modal, PromptDialog } from '@/components/ui'
import { GROUP_PALETTE } from './constants'
import type { SidebarState } from './useSidebarState'

/** 分组管理弹层：色标 / 新建（可带待移入清单）/ 重命名 / 删除 */
export function GroupDialogs({ s }: { s: SidebarState }): React.JSX.Element {
  const { t } = useI18n()
  const { colorFor, setColorForState, displayGroup, pendingDeleteGroup, renamingGroup } = s

  return (
    <>
      {colorFor && (
        <Modal
          open
          title={t('conn.ui.sidebar.groupColorTitle', { group: displayGroup(colorFor) })}
          onClose={() => setColorForState(null)}
        >
          <div className="flex flex-wrap gap-2 py-2">
            {GROUP_PALETTE.map((c) => (
              <button
                key={c}
                className="h-7 w-7 rounded-full border border-edge-soft transition-colors duration-fast hover:border-accent/70 focus-visible:border-accent/70"
                style={{ background: c }}
                title={c}
                onClick={() => {
                  void s.setGroupColor(colorFor, c)
                  setColorForState(null)
                }}
              />
            ))}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              className="btn"
              onClick={() => {
                void s.setGroupColor(colorFor, undefined)
                setColorForState(null)
              }}
            >
              {t('conn.ui.sidebar.clearColor')}
            </button>
            <button className="btn" onClick={() => setColorForState(null)}>
              {t('conn.ui.cancel')}
            </button>
          </div>
        </Modal>
      )}

      <PromptDialog
        open={s.newGroupOpen}
        title={t('conn.ui.sidebar.newGroup')}
        label={t('conn.ui.sidebar.newGroupLabel')}
        placeholder={t('conn.ui.sidebar.newGroupPlaceholder')}
        onCancel={() => {
          s.setNewGroupOpen(false)
          s.setPendingMoveIds(null)
        }}
        onConfirm={(name) => {
          s.setNewGroupOpen(false)
          const waitMove = s.pendingMoveIds
          s.setPendingMoveIds(null)
          void s.createGroup(name).then(async (ok) => {
            if (!ok) return
            if (!waitMove || waitMove.length === 0) {
              useToastStore.getState().push({
                kind: 'success',
                title: t('conn.ui.sidebar.groupCreated', { name })
              })
              return
            }
            const n = await s.moveToGroup(waitMove, name.trim())
            if (n > 0) {
              useToastStore.getState().push({
                kind: 'success',
                title: t('conn.ui.sidebar.groupCreatedMoved', { name, count: n })
              })
              s.setSelectedIds(new Set())
            } else {
              // 组建好了但一条都没搬过去（连接已被别处删掉等），也得说清楚
              useToastStore.getState().push({
                kind: 'warning',
                title: t('conn.ui.sidebar.groupCreatedNoMove', { name })
              })
            }
          })
        }}
      />

      <PromptDialog
        open={renamingGroup !== null}
        title={t('conn.ui.sidebar.menu.renameGroup')}
        label={t('conn.ui.sidebar.newNameLabel')}
        defaultValue={renamingGroup ?? ''}
        onCancel={() => s.setRenamingGroup(null)}
        onConfirm={(name) => {
          const old = renamingGroup
          s.setRenamingGroup(null)
          if (!old) return
          void s.renameGroup(old, name).then((ok) => {
            if (ok) {
              useToastStore.getState().push({
                kind: 'success',
                title: t('conn.ui.sidebar.groupRenamed', { name })
              })
            }
          })
        }}
      />

      <ConfirmDialog
        open={pendingDeleteGroup !== null}
        title={t('conn.ui.sidebar.menu.deleteGroup')}
        danger
        confirmText={t('conn.ui.delete')}
        message={
          <>
            {t('conn.ui.sidebar.deleteGroupConfirmPrefix')}
            <span className="font-medium text-ink">
              {' '}
              「{pendingDeleteGroup ? displayGroup(pendingDeleteGroup) : ''}」{' '}
            </span>
            {t('conn.ui.sidebar.deleteGroupConfirmSuffix')}
            <div className="mt-2 text-2xs text-ink-3">
              {t('conn.ui.sidebar.deleteGroupCountPrefix')}
              <span className="font-medium text-ink">
                {' '}
                {/*
                 * 按全量 connections 数，不用 groups：搜索状态下 groups 只含命中项，
                 * 会显示成「该分组内共 0 条连接」，而确认后组织上全删。
                 */}
                {s.connections.filter((c) => (c.group || DEFAULT_GROUP) === pendingDeleteGroup).length}{' '}
              </span>
              {t('conn.ui.sidebar.deleteGroupCountSuffix')}
            </div>
          </>
        }
        onCancel={() => s.setPendingDeleteGroup(null)}
        onConfirm={() => {
          const target = pendingDeleteGroup
          s.setPendingDeleteGroup(null)
          if (!target) return
          void s.deleteGroup(target).then((n) => {
            if (n !== null) {
              useToastStore.getState().push({
                kind: 'success',
                title: t('conn.ui.sidebar.groupDeleted', {
                  group: displayGroup(target),
                  count: n
                })
              })
            }
          })
        }}
      />
    </>
  )
}
