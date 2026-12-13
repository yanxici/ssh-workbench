import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type {
  BackupDetail,
  BackupDiffResult,
  IpcResult,
  NetProbeResult,
  SessionInfo,
  TransferRecord
} from '@shared/types'
import { useSftpStore, fileTabKey } from '@/stores/sftpStore'
import { useBackupStore } from '@/stores/backupStore'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { useTransferStore } from '@/stores/transferStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useToastStore } from '@/stores/toastStore'

function ok<T>(data: T): Promise<IpcResult<T>> {
  return Promise.resolve({ ok: true, data })
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const SESSION_A: SessionInfo = {
  id: 'sess-a',
  connectionId: 'conn-a',
  title: 'Device-A',
  host: '10.0.0.1',
  port: 22,
  username: 'root',
  status: 'connected',
  kind: 'ssh',
  startedAt: 1000
}

const SESSION_B: SessionInfo = {
  id: 'sess-b',
  connectionId: 'conn-b',
  title: 'Device-B',
  host: '10.0.0.2',
  port: 22,
  username: 'root',
  status: 'connected',
  kind: 'ssh',
  startedAt: 1000
}

beforeEach(() => {
  useToastStore.setState({ toasts: [] })
  useSessionStore.setState({ sessions: [SESSION_A, SESSION_B], activeId: 'sess-a' })
  useSftpStore.setState({
    sessionId: 'sess-a',
    editorsByKey: {},
    activeEditorKey: null,
    editorTabs: [],
    editing: null,
    editorDirty: false,
    editorEditSeq: 0,
    editorConflict: null,
    editorTabsLimitRequest: null,
    pendingEditorOpen: null,
    openingEditor: null,
    openEditorSeq: 0,
    activeLogKey: null
  })
  useBackupStore.setState({
    selectedId: null,
    detail: null,
    compareSessionId: null,
    diffPath: null,
    diff: null,
    diffing: false,
    diffs: {},
    diffAllRunning: false
  })
  useFirmwareStore.getState().stopWaitOnline()
  useFirmwareStore.setState({
    sessionId: null,
    waitPort: 22,
    wait: { waiting: false, online: false, attempts: 0 }
  })
})

afterEach(() => {
  useFirmwareStore.getState().stopWaitOnline()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Batch 2 前端可靠性回归（Bug 9 / 10 / 11 / 12 / 13）', () => {
  it('Bug 9：大文件仍在流式加载时打开另一文件不会取消原读取流，后台可正常收尾；仅关闭或重载自身时取消', async () => {
    const canceled: string[] = []
    const evicted: string[] = []
    let readCount = 0

    vi.stubGlobal('window', {
      api: {
        editor: {
          evict: (key: string): Promise<IpcResult<void>> => {
            evicted.push(key)
            return ok(undefined)
          }
        },
        sftp: {
          stat: (_sid: string, path: string) =>
            ok({ size: path === '/big.log' ? 8_000_000 : 12, mtime: 1000 }),
          beginReadText: (_sid: string, path: string) => {
            readCount += 1
            if (path === '/big.log') {
              return ok({
                content: 'first-chunk',
                encoding: 'utf-8' as const,
                size: 8_000_000,
                mtime: 1000,
                received: 1_000_000,
                done: false,
                streamId: `stream-big-${readCount}`,
                mode: 'sftp' as const
              })
            }
            return ok({
              content: 'small-file',
              encoding: 'utf-8' as const,
              size: 10,
              mtime: 1000,
              received: 10,
              done: true,
              streamId: null,
              mode: 'sftp' as const
            })
          },
          cancelReadText: (streamId: string) => {
            canceled.push(streamId)
            return ok(undefined)
          }
        }
      }
    })

    const store = useSftpStore
    await store.getState().openEditor('sess-a', '/big.log')
    const keyBig = fileTabKey('sess-a', '/big.log')
    expect(store.getState().editorsByKey[keyBig]?.streamId).toBe('stream-big-1')
    expect(store.getState().editorsByKey[keyBig]?.loading).toBe(true)

    // 打开另一个文件时，绝不能取消大文件的读取流
    await store.getState().openEditor('sess-a', '/other.txt')
    expect(canceled).toEqual([])
    expect(store.getState().activeEditorKey).toBe(fileTabKey('sess-a', '/other.txt'))
    expect(store.getState().editorsByKey[keyBig]?.loading).toBe(true)

    // 后台大文件流式读完后，即便前台在 /other.txt，后台状态也能正确收尾
    store.getState().finishEditorStream('stream-big-1')
    expect(store.getState().editorsByKey[keyBig]?.loading).toBe(false)
    expect(store.getState().editorsByKey[keyBig]?.streamId).toBeNull()

    // 再次强制重载 /big.log 拿到新流 stream-big-3，然后强制重载一次应只取消旧的同 key 流
    await store.getState().openEditor('sess-a', '/big.log', true)
    expect(store.getState().editorsByKey[keyBig]?.streamId).toBe('stream-big-3')
    await store.getState().openEditor('sess-a', '/big.log', true)
    expect(canceled).toEqual(['stream-big-3'])

    // 切到 /other.txt 后通过 removeEditorTab 移除后台 /big.log，应取消其剩余流并清理缓存
    store.getState().activateEditorTab(fileTabKey('sess-a', '/other.txt'))
    store.getState().removeEditorTab('sess-a', '/big.log')
    expect(canceled).toEqual(['stream-big-3', 'stream-big-4'])
    expect(evicted).toContain(keyBig)
  })

  it('Bug 10：配置备份单文件对比与全部对比切换设备后，旧设备回包不会污染新设备结果', async () => {
    const singleA = deferred<IpcResult<BackupDiffResult>>()
    const allA1 = deferred<IpcResult<BackupDiffResult>>()
    const allA2 = deferred<IpcResult<BackupDiffResult>>()
    const singleB = deferred<IpcResult<BackupDiffResult>>()

    const diffMock = vi.fn((_backupId: string, path: string, sessionId: string) => {
      if (sessionId === 'sess-a' && path === '/etc/a.conf') return singleA.promise
      if (sessionId === 'sess-a' && path === '/etc/b.conf') return allA2.promise
      if (sessionId === 'sess-b' && path === '/etc/a.conf') return singleB.promise
      return allA1.promise
    })

    vi.stubGlobal('window', {
      api: {
        backups: { diff: diffMock }
      }
    })

    const detail: BackupDetail = {
      id: 'bak-1',
      name: 'baseline',
      connectionId: 'conn-a',
      connectionName: 'Device-A',
      createdAt: 1000,
      fileCount: 2,
      totalBytes: 20,
      files: [
        { path: '/etc/a.conf', content: 'old-a', size: 5, encoding: 'utf-8' },
        { path: '/etc/b.conf', content: 'old-b', size: 5, encoding: 'utf-8' }
      ]
    }
    useBackupStore.setState({ selectedId: 'bak-1', detail, compareSessionId: 'sess-a' })

    // 1. 单文件对比在途切换设备到 B
    const runningSingleA = useBackupStore.getState().runDiff('/etc/a.conf')
    useBackupStore.getState().setCompareSessionId('sess-b')
    expect(useBackupStore.getState().diffing).toBe(false)

    // 在 B 上也发起一次对比，随后先返回旧的 A 回包
    const runningSingleB = useBackupStore.getState().runDiff('/etc/a.conf')
    expect(useBackupStore.getState().diffing).toBe(true)

    singleA.resolve({
      ok: true,
      data: { status: 'changed', oldText: 'old-a', newText: 'from-A' }
    })
    await runningSingleA

    // A 的结果绝不能写进 B，也不能把 B 的 diffing 过早清成 false
    expect(useBackupStore.getState().diff).toBeNull()
    expect(useBackupStore.getState().diffs['/etc/a.conf']).toBeUndefined()
    expect(useBackupStore.getState().diffing).toBe(true)

    singleB.resolve({
      ok: true,
      data: { status: 'changed', oldText: 'old-a', newText: 'from-B' }
    })
    await runningSingleB
    expect(useBackupStore.getState().diff?.newText).toBe('from-B')
    expect(useBackupStore.getState().diffing).toBe(false)

    // 2. 全部对比在途切换设备 A -> B，A 的迟到回包不得污染 B
    useBackupStore.getState().setCompareSessionId('sess-a')
    diffMock.mockImplementation((_backupId: string, path: string, sessionId: string) => {
      if (sessionId === 'sess-a' && path === '/etc/a.conf') return allA1.promise
      return allA2.promise
    })
    const runningAllA = useBackupStore.getState().diffAll()
    useBackupStore.getState().setCompareSessionId('sess-b')
    expect(useBackupStore.getState().diffAllRunning).toBe(false)

    allA1.resolve({ ok: true, data: { status: 'changed', oldText: 'old-a', newText: 'all-A-1' } })
    allA2.resolve({ ok: true, data: { status: 'changed', oldText: 'old-b', newText: 'all-A-2' } })
    await runningAllA

    expect(useBackupStore.getState().compareSessionId).toBe('sess-b')
    expect(useBackupStore.getState().diffs).toEqual({})
  })

  it('Bug 11：固件升级等待上线期间切换目标设备，旧设备探针回包不会误标新设备上线且旧轮询立刻停止', async () => {
    vi.useFakeTimers()
    const probeA = deferred<IpcResult<NetProbeResult>>()
    const probedHosts: string[] = []

    vi.stubGlobal('window', {
      api: {
        firmware: {
          probe: (host: string) => {
            probedHosts.push(host)
            return probeA.promise
          }
        }
      }
    })

    useFirmwareStore.getState().setSessionId('sess-a')
    await useFirmwareStore.getState().startWaitOnline()
    expect(probedHosts).toEqual(['10.0.0.1'])
    expect(useFirmwareStore.getState().wait.waiting).toBe(true)

    // 切换到设备 B
    useFirmwareStore.getState().setSessionId('sess-b')
    expect(useFirmwareStore.getState().sessionId).toBe('sess-b')
    expect(useFirmwareStore.getState().wait).toEqual({ waiting: false, online: false, attempts: 0 })

    // 仅设备 A 延迟返回上线成功 8ms
    probeA.resolve({ ok: true, data: { reachable: true, latencyMs: 8 } })
    await Promise.resolve()
    await Promise.resolve()

    // 当前目标 B 绝不能被误标 online=true / lastLatency=8
    expect(useFirmwareStore.getState().sessionId).toBe('sess-b')
    expect(useFirmwareStore.getState().wait.online).toBe(false)
    expect(useFirmwareStore.getState().wait.lastLatency).toBeUndefined()
    expect(useToastStore.getState().toasts).toEqual([])

    // 推进多个轮询周期，确认旧设备 A 的定时器已被彻底清理
    vi.advanceTimersByTime(10_000)
    expect(probedHosts).toEqual(['10.0.0.1'])
  })

  it('Bug 12 & Bug 13：传输记录重试原样保留目录上传 remoteDir/keepRoot，下载重试显式传入 resume 断点参数', async () => {
    const uploadCalls: Array<{
      sid: string
      paths: string[]
      dir: string
      opts?: { keepRoot?: boolean; force?: boolean }
    }> = []
    const downloadCalls: Array<{
      sid: string
      paths: string[]
      dir: string
      opts?: { resume?: boolean; resumeLocalPath?: string }
    }> = []

    vi.stubGlobal('window', {
      api: {
        sftp: {
          upload: (
            sid: string,
            paths: string[],
            dir: string,
            opts?: { keepRoot?: boolean; force?: boolean }
          ) => {
            uploadCalls.push({ sid, paths, dir, opts })
            return ok(['t-up'])
          },
          download: (
            sid: string,
            paths: string[],
            dir: string,
            opts?: { resume?: boolean; resumeLocalPath?: string }
          ) => {
            downloadCalls.push({ sid, paths, dir, opts })
            return ok(['t-dl'])
          }
        },
        transfer: {
          list: () => ok([]),
          stats: () => ok({ total: 0, withDetail: 0 })
        }
      }
    })

    // 1. Bug 12：目录内容直接上传到 /target（keepRoot=false）重试不应多拼一层 mydir
    const flatDirRecord: TransferRecord = {
      id: 'rec-1',
      connectionId: 'conn-a',
      direction: 'upload',
      via: 'sftp',
      localPath: 'D:\\work\\mydir',
      remotePath: '/target',
      remoteDir: '/target',
      keepRoot: false,
      fileName: 'mydir',
      size: 1,
      transferred: 0,
      unit: 'files',
      status: 'error',
      startedAt: 1000
    }
    await useTransferStore.getState().retry(flatDirRecord)
    expect(uploadCalls[0]).toEqual({
      sid: 'sess-a',
      paths: ['D:\\work\\mydir'],
      dir: '/target',
      opts: { keepRoot: false }
    })

    // 2. Bug 12：keepRoot=true 时保留目录名
    const keepRootRecord: TransferRecord = {
      ...flatDirRecord,
      id: 'rec-2',
      remotePath: '/target/mydir',
      remoteDir: '/target',
      keepRoot: true
    }
    await useTransferStore.getState().retry(keepRootRecord)
    expect(uploadCalls[1]).toEqual({
      sid: 'sess-a',
      paths: ['D:\\work\\mydir'],
      dir: '/target',
      opts: { keepRoot: true }
    })

    // 3. Bug 13：下载记录重试传 resume: true + resumeLocalPath；文件树正常下载不传 resume
    const dlRecord: TransferRecord = {
      id: 'rec-3',
      connectionId: 'conn-a',
      direction: 'download',
      via: 'sftp',
      localPath: 'D:\\downloads\\app.log',
      remotePath: '/var/log/app.log',
      fileName: 'app.log',
      size: 1024,
      transferred: 256,
      status: 'error',
      startedAt: 1000
    }
    await useTransferStore.getState().retry(dlRecord)
    expect(downloadCalls[0]).toEqual({
      sid: 'sess-a',
      paths: ['/var/log/app.log'],
      dir: 'D:\\downloads',
      opts: { resume: true, resumeLocalPath: 'D:\\downloads\\app.log' }
    })

    await useSftpStore.getState().downloadPaths('sess-a', ['/var/log/app.log'], 'D:\\downloads')
    expect(downloadCalls[1]).toEqual({
      sid: 'sess-a',
      paths: ['/var/log/app.log'],
      dir: 'D:\\downloads',
      opts: undefined
    })
  })
})
