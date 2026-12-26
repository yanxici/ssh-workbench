import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import type { Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { isolateHistory } from '@codemirror/commands'
import { useI18n } from '@/i18n'
import { useSftpStore, type EditorTabMeta, type EditorConflict, fileTabKey } from '@/stores/sftpStore'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { EDITOR_FONT_DEFAULT, type SelectionSummary } from '@/lib/editorText'
import { useToastStore } from '@/stores/toastStore'
import { LARGE_FILE_BYTES, detectLineSeparator } from './remoteEditor/editorCore'
import { syncHorizontalExtentEffect } from './remoteEditor/horizontalExtent'
import { useEditorStream } from './remoteEditor/useEditorStream'
import { useEditorSearch } from './remoteEditor/useEditorSearch'
import { useFindReplace } from './remoteEditor/useFindReplace'
import { useEditorContextMenu } from './remoteEditor/useEditorContextMenu'
import { useGotoLine } from './remoteEditor/useGotoLine'
import { useEditorView } from './remoteEditor/useEditorView'
import { useEditorHotkeys } from './remoteEditor/useEditorHotkeys'
import { useSaveLifecycle } from './remoteEditor/useSaveLifecycle'
import { useDraftRegistration } from './remoteEditor/useDraftRegistration'
import { EditorToolbar } from './remoteEditor/EditorToolbar'
import {
  EditorCloseConfirmBar,
  EditorConflictBar,
  EditorLoadBanner,
  EditorPendingOpenBar
} from './remoteEditor/EditorBanners'
import { EditorGotoBar } from './remoteEditor/EditorGotoBar'
import { EditorFindBar } from './remoteEditor/EditorFindBar'
import { EditorContextMenu } from './remoteEditor/EditorContextMenu'
import { EditorStatusBar } from './remoteEditor/EditorStatusBar'
import type { CursorPos, RemoteEditorProps } from './remoteEditor/types'

/**
 * 远程文本编辑器（主工作区内的文件标签页，不是弹窗）。
 *
 * 性能约束：
 * - 文档只存在 CodeMirror 的 Text rope 里，React 不持有逐字符状态；
 * - 输入只更新光标/行数/脏标记，且用 rAF 合帧，避免每个按键重渲染外壳；
 * - 高亮只扫描 viewport，而不是打开时遍历 20MB 全文；
 * - 保存时才按原换行格式序列化文档，保存点复用 CodeMirror 的不可变文本。
 *
 * 本文件只做编排：CodeMirror 扩展、流式读取、查找、跳转、右键菜单、快捷键与
 * 各条浮层/状态栏都在 ./remoteEditor/ 下按职责拆分；保存与脏态收尾留在这里。
 */
export function RemoteEditor({
  sessionId,
  revision,
  path,
  content,
  encoding = 'utf-8',
  decodeErrors = false,
  active,
  initialDirty = false,
  readMs = 0,
  readMode,
  fallbackReason,
  size,
  received: initialReceived,
  loading: initialLoading,
  streamId,
  closeRequest,
  pendingOpen,
  onClose,
  onReload,
  conflict,
  onResolveConflict,
  onDirtyChange,
  onConfirmPendingOpen,
  onCancelPendingOpen
}: RemoteEditorProps): React.JSX.Element {
  const { t } = useI18n()
  const viewRef = useRef<EditorView | null>(null)
  /*
   * 大文件扫描只做一次。写成 useRef(detectLineSeparator(content)) 会让
   * 20MB 的换行统计在每次光标/搜索/脏状态更新时都重跑一遍，直接毁掉输入延迟。
   */
  const [initialLineSeparator] = useState(() => detectLineSeparator(content))
  const initialBytes = size
  const onCloseRef = useRef(onClose)
  const onDirtyChangeRef = useRef(onDirtyChange)
  const tRef = useRef(t)
  const saveRef = useRef<(closeAfter: boolean) => Promise<boolean>>(() =>
    Promise.resolve(false)
  )
  const requestCloseRef = useRef<() => void>(() => undefined)
  const toggleWordWrapRef = useRef<() => void>(() => undefined)
  // 切回带未保存草稿的标签时沿用其脏标记，否则标签圆点亮着、编辑器状态栏却显示已保存
  const dirtyRef = useRef(initialDirty)
  const savedDocRef = useRef<Text | null>(null)
  const savingRef = useRef(false)
  const lastCloseRequestRef = useRef(closeRequest)
  const activeRef = useRef(active)
  activeRef.current = active
  const draftMetaRef = useRef({ sessionId, path, revision })
  draftMetaRef.current = { sessionId, path, revision }

  const [ready, setReady] = useState(false)
  const [dirty, setDirty] = useState(initialDirty)
  const [saving, setSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [cursor, setCursor] = useState<CursorPos>({ line: 1, col: 1 })
  const [selectionSummary, setSelectionSummary] = useState<SelectionSummary>({
    chars: 0,
    lines: 0,
    cursors: 1
  })
  const [lineCount, setLineCount] = useState(1)
  const [wordWrap, setWordWrap] = useState(false)
  const [fontSize, setFontSize] = useState(EDITOR_FONT_DEFAULT)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  onCloseRef.current = onClose
  onDirtyChangeRef.current = onDirtyChange
  tRef.current = t

  /*
   * 主区对已打开标签常挂（只切 hidden），实例只在关标签或重新载入（rev 变）时卸载。
   * 草稿只在卸载这一刻序列化回 store（逐键 sliceDoc 会拖垮 20MB 文件的输入延迟）。
   * 必须声明在 useEditorView 之前：卸载清理按声明顺序执行，它会先销毁 view。
   * rev 不符说明文档已被重新载入，旧草稿不能回写覆盖新内容。
   */
  useEffect(() => {
    /*
     * 要的是卸载那一刻的 view（挂载时它还是 null），不能在 effect 体内快照 .current；
     * 持有 ref 容器、清理时再取值，语义不变且不触发 exhaustive-deps 告警
     */
    const viewHolder = viewRef
    return () => {
      const view = viewHolder.current
      if (!view) return
      const store = useSftpStore.getState()
      const meta = draftMetaRef.current
      const key = fileTabKey(meta.sessionId, meta.path)
      const current = store.editorsByKey[key]
      if (!current || current.rev !== meta.revision) return
      // 未改动且流式追加已落进 content（长度一致）时无需序列化
      if (!dirtyRef.current && view.state.doc.length === current.content.length) return
      store.updateEditorDraft(key, view.state.sliceDoc(), dirtyRef.current)
    }
  }, [])

  const isLarge = initialBytes >= LARGE_FILE_BYTES

  const { loading, loadError, received, streamPerf, loadingRef, loadErrorRef } = useEditorStream({
    initialLoading,
    initialReceived,
    streamId,
    ready,
    initialBytes,
    viewRef,
    savedDocRef,
    tRef,
    setLineCount
  })
  const search = useEditorSearch({ viewRef, loadingRef, loading, ready, initialBytes, path })
  const { findOpen, setFindOpen } = search
  const find = useFindReplace({ viewRef, search, t })
  const menu = useEditorContextMenu({ viewRef, openFindBar: find.openFindBar })
  const goto = useGotoLine({ viewRef, cursorLine: cursor.line, setContextMenu: menu.setContextMenu })

  const lifecycle = useSaveLifecycle({ dirty, conflict, revision, savingRef })
  useDraftRegistration({ sessionId, path, revision, viewRef, savedDocRef, dirtyRef, setDirty })

  const requestClose = (): void => {
    if (lifecycle.isBusy()) return
    if (dirtyRef.current) {
      setConfirmClose(true)
      return
    }
    onCloseRef.current()
  }
  requestCloseRef.current = requestClose

  const doSave = async (
    closeAfter: boolean,
    open?: EditorTabMeta,
    overwrite?: EditorConflict
  ): Promise<boolean> => {
    const view = viewRef.current
    if (!view || savingRef.current || useSftpStore.getState().editing?.rev !== revision) return false
    if (loadingRef.current || loadErrorRef.current) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tRef.current(
          loadErrorRef.current ? 'editor.partialReadonly' : 'editor.waitLoad'
        )
      })
      return false
    }
    savingRef.current = true
    setSaving(true)
    setConfirmClose(false)
    /*
     * 保存的是这一刻的文档快照：等待回包期间用户完全可能继续输入，
     * 收尾时必须拿快照和当前文档比对，只有完全一致才能清掉脏标记，
     * 否则会把这期间敲进去、根本没写进远端的内容当成「已保存」。
     */
    const snapshot = view.state
    try {
      view.dispatch({ annotations: isolateHistory.of('full') })
      const written = await useSftpStore.getState().saveEditor(snapshot.sliceDoc(), {
        close: closeAfter, open, overwrite
      })
      /*
       * 保存期间用户已经切走/关掉这份文档：当前文档另有其人，
       * 这里不能再用旧回调去清脏或关闭，否则会误关别人正在编辑的标签。
       */
      if (!written || viewRef.current !== view || useSftpStore.getState().editing?.rev !== revision) return false
      savedDocRef.current = snapshot.doc
      if (!snapshot.doc.eq(view.state.doc)) {
        dirtyRef.current = true
        setDirty(true)
        onDirtyChangeRef.current(true)
        useToastStore.getState().push({
          kind: 'warning',
          title: tRef.current('editor.changedWhileSaving')
        })
        return false
      }
      dirtyRef.current = false
      setDirty(false)
      onDirtyChangeRef.current(false)
      if (closeAfter) {
        onCloseRef.current()
      } else if (open) {
        onConfirmPendingOpen(open)
      } else {
        setJustSaved(true)
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
        savedTimerRef.current = setTimeout(() => setJustSaved(false), 2000)
      }
      return true
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  // 所有保存入口统一经状态机包装；doSave 函数体保持原样（回归脚本会把它抠进沙箱执行）
  const save = lifecycle.bindSave(doSave)
  saveRef.current = save

  toggleWordWrapRef.current = () => setWordWrap((v) => !v)

  const keymapRefs = {
    saveRef,
    openFindBarRef: find.openFindBarRef,
    openGotoBarRef: goto.openGotoBarRef,
    toggleWordWrapRef,
    jumpMatchRef: find.jumpMatchRef
  }
  const { hostRef, buildMs } = useEditorView({
    content,
    path,
    initialBytes,
    initialLineSeparator,
    ready,
    wordWrap,
    fontSize,
    viewRef,
    savedDocRef,
    dirtyRef,
    onDirtyChangeRef,
    searchCompartmentRef: search.searchCompartmentRef,
    searchVersionRef: search.searchVersionRef,
    findOpenRef: search.findOpenRef,
    scheduleSearchRef: search.scheduleSearchRef,
    keymapRefs,
    setDirty,
    setReady,
    setLineCount,
    setCursor,
    setSelectionSummary
  })
  useEditorHotkeys({
    active,
    findOpenRef: search.findOpenRef,
    queryRef: search.queryRef,
    setFindOpen,
    setFontSize,
    keymapRefs
  })

  useEffect(() => {
    if (!active || !ready) return
    const raf = requestAnimationFrame(() => {
      const view = viewRef.current
      if (!view) return
      view.requestMeasure()
      // 补做后台期间被推迟的横向宽度回收（空 measure 不会通知插件）
      view.dispatch({ effects: syncHorizontalExtentEffect.of(undefined) })
      view.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [active, ready])

  // 关闭请求是全局计数，常挂实例都会收到，只有前台那个响应（目标标签已在同一提交切到前台）
  useEffect(() => {
    if (closeRequest === lastCloseRequestRef.current) return
    lastCloseRequestRef.current = closeRequest
    if (activeRef.current) requestCloseRef.current()
  }, [closeRequest])

  const { contextMenu, setContextMenu } = menu
  useOverlayEscape(active && (contextMenu !== null || goto.gotoOpen || findOpen || confirmClose), () => {
    if (contextMenu !== null) {
      setContextMenu(null)
      return
    }
    if (confirmClose) {
      setConfirmClose(false)
      return
    }
    if (goto.gotoOpen) {
      goto.closeGoto()
      return
    }
    if (findOpen) find.closeFind()
  })

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    }
  }, [])

  const hasSelection = selectionSummary.chars > 0
  const hasSingleLineSelection = (() => {
    const view = viewRef.current
    if (!view || !hasSelection) return false
    const main = view.state.selection.main
    if (main.empty || main.to - main.from > 120) return false
    return !view.state.sliceDoc(main.from, main.to).includes('\n')
  })()
  const eolLabel = initialLineSeparator === '\r\n' ? 'CRLF' : 'LF'

  return (
    <div
      data-editor-pane=""
      data-editor-bytes={String(initialBytes)}
      data-editor-lines={String(lineCount)}
      data-editor-dirty={dirty ? '1' : '0'}
      data-editor-active={active ? '1' : '0'}
      data-editor-pending={pendingOpen ? '1' : '0'}
      data-editor-read-ms={String(readMs)}
      data-editor-read-mode={readMode ?? ''}
      data-editor-fallback-reason={fallbackReason ?? ''}
      data-editor-build-ms={String(buildMs)}
      data-editor-loading={loading ? '1' : '0'}
      data-editor-received={String(received)}
      data-editor-load-error={loadError ? '1' : '0'}
      data-editor-stream-read-ms={String(streamPerf.readMs)}
      data-editor-stream-append-ms={String(streamPerf.appendMs)}
      className="flex h-full min-h-0 flex-col bg-app"
    >
      <EditorToolbar
        path={path}
        isLarge={isLarge}
        encoding={encoding}
        wordWrap={wordWrap}
        gotoOpen={goto.gotoOpen}
        findOpen={findOpen}
        replaceOpen={search.replaceOpen}
        onToggleWordWrap={() => setWordWrap((v) => !v)}
        onOpenGoto={goto.openGotoBar}
        onCloseGoto={goto.closeGoto}
        onOpenFind={find.openFindBar}
        onCloseFind={find.closeFind}
        onReload={() => lifecycle.reload(onReload)}
        onRequestClose={requestClose}
      />

      {conflict && (
        <EditorConflictBar
          path={path}
          conflict={conflict}
          onOverwrite={(c) => void save(c.close, c.open, c)}
          onResolveConflict={lifecycle.resolveConflict(onResolveConflict)}
        />
      )}

      {(loading || loadError) && (
        <EditorLoadBanner
          loading={loading}
          received={received}
          initialBytes={initialBytes}
          readMode={readMode}
        />
      )}

      {pendingOpen && (
        <EditorPendingOpenBar
          pendingOpen={pendingOpen}
          saving={saving}
          onCancelPendingOpen={onCancelPendingOpen}
          onConfirmPendingOpen={onConfirmPendingOpen}
          onSaveAndOpen={(open) => void save(false, open)}
        />
      )}

      {goto.gotoOpen && <EditorGotoBar goto={goto} lineCount={lineCount} />}

      {findOpen && <EditorFindBar search={search} find={find} />}

      {confirmClose && (
        <EditorCloseConfirmBar
          saving={saving}
          onKeepEditing={() => setConfirmClose(false)}
          onDiscardClose={onClose}
          onSaveAndClose={() => void save(true)}
        />
      )}

      <div className="relative min-h-0 flex-1" onContextMenu={menu.handleEditorContextMenu}>
        <div ref={hostRef} data-editor-host="" className="h-full w-full overflow-hidden" />
        {!ready && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 bg-app text-xs text-ink-3">
            <Loader2 size={14} className="animate-spin" />
            {t('editor.loading')}
          </div>
        )}
      </div>

      {contextMenu && (
        <EditorContextMenu
          position={contextMenu}
          hasSelection={hasSelection}
          hasSingleLineSelection={hasSingleLineSelection}
          menu={menu}
          onGotoLine={goto.openGotoBar}
        />
      )}

      <EditorStatusBar
        cursor={cursor}
        selectionSummary={selectionSummary}
        lineCount={lineCount}
        eolLabel={eolLabel}
        fontSize={fontSize}
        loading={loading}
        loadError={loadError}
        received={received}
        initialBytes={initialBytes}
        decodeErrors={decodeErrors}
        dirty={dirty}
        justSaved={justSaved}
        saving={saving}
        onOpenGoto={goto.openGotoBar}
        onResetFontSize={() => setFontSize(EDITOR_FONT_DEFAULT)}
        onRequestClose={requestClose}
        onSave={(closeAfter) => void save(closeAfter)}
      />
    </div>
  )
}
