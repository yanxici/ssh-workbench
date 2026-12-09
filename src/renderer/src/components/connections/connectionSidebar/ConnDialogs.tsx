import type * as React from 'react'
import { lazy, Suspense } from 'react'
import { FileDown, FileUp } from 'lucide-react'
import { connectionAddress } from '@shared/serialDisplay'
import { DEFAULT_GROUP } from '@/stores/connection/groupPrefs'
import { useToastStore } from '@/stores/toastStore'
import { useI18n } from '@/i18n'
import { ConfirmDialog, ContextMenu } from '@/components/ui'
import { BatchTagsEditor } from './BatchTagsEditor'
import type { SidebarState } from './useSidebarState'

const ConnTransferDialog = lazy(() =>
  import('../ConnTransferDialog').then((m) => ({ default: m.ConnTransferDialog }))
)

/** 连接级弹层：移到分组 / 导入导出 / 批量移动 / 批量删除 / 单条删除 / 批量标签 */
export function ConnDialogs({ s }: { s: SidebarState }): React.JSX.Element {
  const { t } = useI18n()
  const {
    movingConn,
    setMovingConn,
    batchMove,
    setBatchMove,
    allGroupNames,
    displayGroup,
    selectedIds,
    setSelectedIds,
    pendingDelete,
    transferMenu,
    transfer
  } = s

  return (
    <>
      {
        /* 移到分组：列出全部分组，点一个就迁过去 */
      }
      {movingConn && (
        <ContextMenu
          x={window.innerWidth / 2 - 90}
          y={window.innerHeight / 2 - 120}
          items={[
            ...allGroupNames.map((g) => ({
              label: displayGroup(g),
              disabled: (movingConn.group || DEFAULT_GROUP) === g,
              onClick: () => {
                const target = movingConn
                setMovingConn(null)
                if (!target) return
                void s.moveToGroup([target.id], g).then((n) => {
                  if (n > 0) {
                    useToastStore.getState().push({
                      kind: 'success',
                      title: t('conn.ui.sidebar.movedOne', { group: displayGroup(g) })
                    })
                  }
                })
              }
            })),
            {
              label: t('conn.ui.sidebar.menu.newGroupAndMove'),
              separatorBefore: true,
              onClick: () => {
                if (movingConn) s.setPendingMoveIds([movingConn.id])
                setMovingConn(null)
                s.setNewGroupOpen(true)
              }
            }
          ]}
          onClose={() => setMovingConn(null)}
        />
      )}

      {transferMenu.menu && (
        <ContextMenu
          x={transferMenu.menu.x}
          y={transferMenu.menu.y}
          items={[
            {
              label: t('conn.ui.sidebar.menu.export'),
              icon: <FileDown size={12} />,
              disabled: s.connections.length === 0,
              onClick: () => s.setTransfer('export')
            },
            {
              label: t('conn.ui.sidebar.menu.import'),
              icon: <FileUp size={12} />,
              onClick: () => s.setTransfer('import')
            }
          ]}
          onClose={transferMenu.closeMenu}
        />
      )}
      {transfer !== null && (
        <Suspense fallback={null}>
          <ConnTransferDialog mode={transfer} onClose={() => s.setTransfer(null)} />
        </Suspense>
      )}

      {
        /* 批量移到分组：从右键菜单的批量项触发，在原右键位置弹出分组列表 */
      }
      {batchMove && (
        <ContextMenu
          x={batchMove.x}
          y={batchMove.y}
          items={[
            ...allGroupNames.map((g) => ({
              label: displayGroup(g),
              onClick: () => {
                const ids = batchMove.ids
                setBatchMove(null)
                s.closeMenu()
                if (!ids) return
                void s.moveToGroup(ids, g).then((n) => {
                  if (n > 0) {
                    useToastStore.getState().push({
                      kind: 'success',
                      title: t('conn.ui.sidebar.movedMany', {
                        count: n,
                        group: displayGroup(g)
                      })
                    })
                    setSelectedIds(new Set())
                  }
                })
              }
            })),
            {
              label: t('conn.ui.sidebar.menu.newGroupAndMove'),
              separatorBefore: true,
              onClick: () => {
                s.setPendingMoveIds(batchMove.ids ?? [])
                setBatchMove(null)
                s.closeMenu()
                s.setNewGroupOpen(true)
              }
            }
          ]}
          onClose={() => setBatchMove(null)}
        />
      )}

      <ConfirmDialog
        open={s.pendingBatchDelete}
        title={t('conn.ui.sidebar.batchDeleteTitle')}
        danger
        confirmText={t('conn.ui.sidebar.batchDeleteConfirmBtn')}
        message={
          <>
            {t('conn.ui.sidebar.batchDeleteConfirmPrefix')}
            <span className="font-medium text-ink"> {selectedIds.size} </span>
            {t('conn.ui.sidebar.batchDeleteConfirmSuffix')}
            <div className="mt-2 text-2xs text-ink-3">{t('conn.ui.sidebar.secretsRemoveNote')}</div>
          </>
        }
        onCancel={() => s.setPendingBatchDelete(false)}
        onConfirm={() => {
          const ids = [...selectedIds]
          s.setPendingBatchDelete(false)
          setSelectedIds(new Set())
          if (ids.length === 0) {
            // 兜底：确实没有目标时不要弹「已删除 0 条」的成功提示
            return
          }
          // 一次 IPC + 一次落盘；逐个 remove 会是 N 次读改写
          void s.removeMany(ids).then((n) => {
            // 0 条要么是全失败，要么本来就一条都没匹配上 —— 都不该报成功
            if (n <= 0) return
            useToastStore.getState().push({
              kind: 'success',
              title: t('conn.ui.sidebar.deletedMany', { count: n })
            })
          })
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('conn.ui.sidebar.deleteConnTitle')}
        danger
        confirmText={t('conn.ui.delete')}
        message={
          <>
            {t('conn.ui.sidebar.deleteConnPrefix')}
            <span className="font-medium text-ink">「{pendingDelete?.name}」</span>
            ({pendingDelete ? connectionAddress(pendingDelete) : ''})
            {t('conn.ui.sidebar.deleteConnSuffix')}
            <div className="mt-2 text-2xs text-ink-3">{t('conn.ui.sidebar.deleteConnNote')}</div>
          </>
        }
        onCancel={() => s.setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete
          s.setPendingDelete(null)
          if (!target) return
          void s.remove(target.id).then((ok) => {
            if (ok) {
              useToastStore.getState().push({
                kind: 'success',
                title: t('conn.ui.sidebar.deletedOne', { name: target.name })
              })
            }
          })
        }}
      />

      {s.batchTagsOpen && (
        <BatchTagsEditor
          selectedIds={selectedIds}
          connections={s.connections}
          onClose={() => s.setBatchTagsOpen(false)}
          onConfirm={() => {
            s.setBatchTagsOpen(false)
            setSelectedIds(new Set())
          }}
        />
      )}
    </>
  )
}
