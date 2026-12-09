import type { KeyBinding } from '@codemirror/view'
import { selectNextOccurrence } from '@codemirror/search'
import type { MutRef } from './types'

export interface EditorKeymapRefs {
  saveRef: MutRef<(closeAfter: boolean) => Promise<boolean>>
  openFindBarRef: MutRef<(withReplace: boolean) => void>
  openGotoBarRef: MutRef<() => void>
  toggleWordWrapRef: MutRef<() => void>
  jumpMatchRef: MutRef<(direction: 'next' | 'prev', stealFocus?: boolean) => void>
}

/**
 * 编辑器内快捷键（焦点在 CodeMirror 内时优先于 defaultKeymap）。
 * 全部经 ref 间接调用：keymap 只在挂载时建一次，回调必须读到最新闭包。
 */
export function createEditorKeymap({
  saveRef,
  openFindBarRef,
  openGotoBarRef,
  toggleWordWrapRef,
  jumpMatchRef
}: EditorKeymapRefs): KeyBinding[] {
  return [
    {
      key: 'Mod-s',
      preventDefault: true,
      run: () => {
        void saveRef.current(false)
        return true
      }
    },
    {
      key: 'Mod-f',
      preventDefault: true,
      run: () => {
        openFindBarRef.current(false)
        return true
      }
    },
    {
      key: 'Mod-h',
      preventDefault: true,
      run: () => {
        openFindBarRef.current(true)
        return true
      }
    },
    {
      key: 'Mod-g',
      preventDefault: true,
      run: () => {
        openGotoBarRef.current()
        return true
      }
    },
    {
      key: 'Mod-d',
      preventDefault: true,
      run: selectNextOccurrence
    },
    {
      key: 'Alt-z',
      preventDefault: true,
      run: () => {
        toggleWordWrapRef.current()
        return true
      }
    },
    {
      key: 'F3',
      preventDefault: true,
      run: () => {
        jumpMatchRef.current('next', false)
        return true
      }
    },
    {
      key: 'Shift-F3',
      preventDefault: true,
      run: () => {
        jumpMatchRef.current('prev', false)
        return true
      }
    }
  ]
}
