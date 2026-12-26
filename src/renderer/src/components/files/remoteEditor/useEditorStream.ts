import { useEffect, useRef, useState } from 'react'
import type { Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { useSftpStore } from '@/stores/sftpStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import {
  acceptChunk,
  beginStream,
  cancelStream,
  createStreamChunkState,
  failStream,
  finishStream
} from '@shared/stateMachines/streamChunkMachine'
import { remoteAppend } from './editorCore'
import type { MutRef, SetState, Translate } from './types'

export interface EditorStreamState {
  loading: boolean
  loadError: boolean
  received: number
  streamPerf: { readMs: number; appendMs: number }
  loadingRef: MutRef<boolean>
  loadErrorRef: MutRef<boolean>
}

/*
 * 后台流式拉取剩余内容。
 *
 * 串行申请下一块，主进程按需读 SFTP —— 天然形成背压，不会一次性把 20MB
 * 塞进渲染进程。第 1 块之外的所有内容都不触发脏标记/撤销历史。
 */
export function useEditorStream({
  initialLoading,
  initialReceived,
  streamId,
  ready,
  initialBytes,
  viewRef,
  savedDocRef,
  tRef,
  setLineCount
}: {
  initialLoading: boolean
  initialReceived: number
  streamId: string | null
  ready: boolean
  initialBytes: number
  viewRef: MutRef<EditorView | null>
  savedDocRef: MutRef<Text | null>
  tRef: MutRef<Translate>
  setLineCount: SetState<number>
}): EditorStreamState {
  const loadingRef = useRef(initialLoading)
  const loadErrorRef = useRef(false)
  const [loading, setLoading] = useState(initialLoading)
  const [received, setReceived] = useState(initialReceived)
  const [streamPerf, setStreamPerf] = useState({ readMs: 0, appendMs: 0 })
  const [loadError, setLoadError] = useState(false)
  // 只取挂载时的首块字节数：父组件若后续刷新该值，不能因此重启整条流
  const initialReceivedRef = useRef(initialReceived)
  loadingRef.current = loading
  loadErrorRef.current = loadError

  useEffect(() => {
    if (!streamId || !ready) return
    let cancelled = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let readMs = 0
    let appendMs = 0
    /*
     * 生命周期交给共享状态机：卸载/换流后迟到的分片会被 acceptChunk 拒收，
     * 进度只认状态机累计的 receivedBytes。IPC 分片不带序号，但这里是串行拉取，
     * 本地自增序号即可；首块在打开时已随 content 下发，记为 seq 0。
     * 熔断由主进程负责，渲染层失败一律不计入 gzip 连续失败。
     */
    const begun = beginStream(createStreamChunkState(), streamId, 'sftp', initialBytes).state
    const stream = { machine: acceptChunk(begun, streamId, 0, initialReceivedRef.current).state }
    let seq = 1
    const pause = (): Promise<void> =>
      new Promise((resolve) => {
        timer = setTimeout(resolve, 40)
      })

    const pull = async (): Promise<void> => {
      while (!cancelled) {
        const readStarted = performance.now()
        const chunk = await call(window.api.sftp.readTextChunk(streamId), {
          silent: true
        })
        const readDone = performance.now()
        if (cancelled) return
        if (!chunk) {
          settled = true
          stream.machine = failStream(stream.machine, streamId, 'read-chunk-failed', false).state
          loadingRef.current = false
          loadErrorRef.current = true
          setLoading(false)
          setLoadError(true)
          useSftpStore.getState().finishEditorStream(streamId, true)
          useToastStore.getState().push({
            kind: 'error',
            title: tRef.current('editor.loadError')
          })
          return
        }
        const view = viewRef.current
        if (!view) return
        // 用户正在输入法组词时先让路，避免远端追加事务打断组合串
        while (view.composing && !cancelled) await pause()
        if (cancelled) return
        // received 是累计字节，差值即本块字节；回退值按 0 计，进度只增不减
        const verdict = acceptChunk(
          stream.machine,
          streamId,
          seq,
          Math.max(0, chunk.received - stream.machine.receivedBytes)
        )
        if (!verdict.accepted) {
          // 重复分片丢弃后继续拉取；过期/非 streaming 说明本流已结束，直接退出
          if (verdict.duplicate) continue
          return
        }
        stream.machine = verdict.state
        seq += 1
        if (chunk.decodeErrors) {
          useSftpStore.getState().markEditorDecodeErrors(streamId)
        }
        if (chunk.content) {
          savedDocRef.current = savedDocRef.current?.append(view.state.toText(chunk.content)) ?? null
          view.dispatch({
            changes: { from: view.state.doc.length, insert: chunk.content },
            annotations: remoteAppend.of(true)
          })
        }
        const appendDone = performance.now()
        readMs += readDone - readStarted
        appendMs += appendDone - readDone
        setReceived(stream.machine.receivedBytes)
        if (chunk.done) {
          settled = true
          stream.machine = finishStream(stream.machine, streamId).state
          /*
           * 最后一次 dispatch 的 lineCount 原本要等 rAF 才更新，而 loading=0
           * 会立刻触发渲染 —— 测试和用户都会先看到少一行的旧值。收尾时同步算一次。
           */
          setLineCount(view.state.doc.lines)
          loadingRef.current = false
          setLoading(false)
          useSftpStore.getState().finishEditorStream(streamId, false)
          setReceived(initialBytes)
          setStreamPerf({ readMs: Math.round(readMs), appendMs: Math.round(appendMs) })
          return
        }
      }
    }

    void pull()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      if (!settled) {
        stream.machine = cancelStream(stream.machine, streamId).state
        void call(window.api.sftp.cancelReadText(streamId), { silent: true })
      }
    }
  }, [streamId, ready, initialBytes, viewRef, savedDocRef, tRef, setLineCount])

  return { loading, loadError, received, streamPerf, loadingRef, loadErrorRef }
}
