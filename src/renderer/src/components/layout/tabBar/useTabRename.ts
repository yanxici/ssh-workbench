import { useState } from 'react'
import { useSessionStore } from '@/stores/sessionStore'

export interface TabRename {
  editingId: string | null
  editText: string
  setEditText: (text: string) => void
  startRename: (id: string, current: string) => void
  commitRename: () => void
  cancelRename: () => void
}

/** 标签双击/右键重命名：编辑态只在标签条内部，提交时写回 sessionStore.setTitle */
export function useTabRename(): TabRename {
  const setTitle = useSessionStore((s) => s.setTitle)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')

  const startRename = (id: string, current: string): void => {
    setEditingId(id)
    setEditText(current)
  }

  const commitRename = (): void => {
    if (editingId && editText.trim()) setTitle(editingId, editText.trim())
    setEditingId(null)
  }

  const cancelRename = (): void => setEditingId(null)

  return { editingId, editText, setEditText, startRename, commitRename, cancelRename }
}
