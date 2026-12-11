import type * as React from 'react'
import { useState } from 'react'
import type { Connection } from '@shared/types'
import { useConnectionStore } from '@/stores/connectionStore'
import { useI18n } from '@/i18n'
import { Modal } from '@/components/ui'

/**
 * 批量编辑标签弹窗
 */
export function BatchTagsEditor({
  selectedIds,
  connections,
  onClose,
  onConfirm
}: {
  selectedIds: Set<string>
  connections: Connection[]
  onClose: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const updateTags = useConnectionStore((s) => s.updateTags)
  const selectedConns = connections.filter((c) => selectedIds.has(c.id))
  const existingTags = Array.from(new Set(selectedConns.flatMap((c) => c.tags)))

  const [tagsInput, setTagsInput] = useState(existingTags.join(', '))
  const [addMode, setAddMode] = useState<'replace' | 'append'>('append')

  return (
    <Modal open title={t('conn.ui.sidebar.batchTagsTitle', { count: selectedIds.size })} onClose={onClose}>
      <div className="space-y-3">
        <div>
          <label className="mb-1 block text-xs text-ink-2">{t('conn.ui.sidebar.batchTagsLabel')}</label>
          <input
            className="input w-full"
            placeholder={t('conn.ui.sidebar.batchTagsPlaceholder')}
            value={tagsInput}
            onChange={(e) => setTagsInput(e.target.value)}
          />
        </div>
        <div className="flex items-center gap-3 text-xs">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="radio"
              className="h-3.5 w-3.5 shrink-0 accent-accent"
              checked={addMode === 'append'}
              onChange={() => setAddMode('append')}
            />
            <span>{t('conn.ui.sidebar.batchTagsAppend')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="radio"
              className="h-3.5 w-3.5 shrink-0 accent-accent"
              checked={addMode === 'replace'}
              onChange={() => setAddMode('replace')}
            />
            <span>{t('conn.ui.sidebar.batchTagsReplace')}</span>
          </label>
        </div>
        {existingTags.length > 0 && addMode === 'append' && (
          <div className="text-2xs text-ink-3">
            {t('conn.ui.sidebar.batchTagsCurrent', { tags: existingTags.join(', ') })}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <button className="btn" onClick={onClose}>
            {t('conn.ui.cancel')}
          </button>
          <button
            className="btn btn-primary"
            onClick={() => {
              const newTags = tagsInput
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean)

              /*
               * 一次批量 IPC，不再逐条 save()。
               * 旧写法对每条连接调一次 save：500 条 = 500 次 IPC，
               * 且每次 save 都会把整个 connections 数组换掉，
               * 侧栏跟着全量重渲染 500 次（每个分组、每行都要重算）。
               */
              void updateTags(
                Array.from(selectedIds),
                newTags,
                addMode === 'replace' ? 'replace' : 'add'
              ).then((n) => {
                // n === 0 表示主进程报错了（call 已经把错误弹出来），
                // 这时再弹一条「已更新 N 条」就是自己打自己的脸
                if (n === 0) return
                onConfirm()
              })
            }}
          >
            {t('conn.ui.confirm')}
          </button>
        </div>
      </div>
    </Modal>
  )
}
