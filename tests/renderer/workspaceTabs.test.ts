import { describe, it, expect, beforeEach } from 'vitest'
import { useSftpStore, fileTabKey } from '../../src/renderer/src/stores/sftpStore'

describe('workspaceTabs (多编辑器与大日志标签模型)', () => {
  beforeEach(() => {
    useSftpStore.setState({
      editing: null,
      editorsByKey: {},
      activeEditorKey: null,
      editorTabs: [],
      logsByKey: {},
      logTabs: [],
      activeLogKey: null,
      largeLog: null,
      editorTabActive: false,
      editorDirty: false,
      openEditorSeq: 0
    })
  })

  describe('多编辑器标签', () => {
    it('T1: 同时打开 A、B 两个文件，各自保持独立草稿与 dirty', () => {
      const keyA = fileTabKey('s1', '/a.txt')
      const keyB = fileTabKey('s1', '/b.txt')
      // 模拟打开 A
      useSftpStore.setState((s) => ({
        openEditorSeq: s.openEditorSeq + 1,
        editing: {
          sessionId: 's1',
          path: '/a.txt',
          content: 'A initial',
          encoding: 'utf-8',
          size: 100,
          received: 100,
          loading: false,
          streamId: null,
          rev: 1,
          dirty: false
        },
        editorsByKey: {
          [keyA]: {
            sessionId: 's1',
            path: '/a.txt',
            content: 'A initial',
            encoding: 'utf-8',
            size: 100,
            received: 100,
            loading: false,
            streamId: null,
            rev: 1,
            dirty: false
          }
        },
        activeEditorKey: keyA,
        editorTabs: [{ sessionId: 's1', path: '/a.txt' }],
        editorTabActive: true,
        editorDirty: false
      }))
      // 修改 A 草稿并标脏
      useSftpStore.getState().updateEditorDraft(keyA, 'A modified', true)
      let state = useSftpStore.getState()
      expect(state.editorsByKey[keyA].dirty).toBe(true)
      expect(state.editorsByKey[keyA].content).toBe('A modified')
      expect(state.editorDirty).toBe(true)
      // 打开 B
      useSftpStore.setState((s) => ({
        openEditorSeq: s.openEditorSeq + 1,
        editing: {
          sessionId: 's1',
          path: '/b.txt',
          content: 'B initial',
          encoding: 'utf-8',
          size: 200,
          received: 200,
          loading: false,
          streamId: null,
          rev: 2,
          dirty: false
        },
        editorsByKey: {
          ...s.editorsByKey,
          [keyB]: {
            sessionId: 's1',
            path: '/b.txt',
            content: 'B initial',
            encoding: 'utf-8',
            size: 200,
            received: 200,
            loading: false,
            streamId: null,
            rev: 2,
            dirty: false
          }
        },
        activeEditorKey: keyB,
        editorTabs: [...s.editorTabs, { sessionId: 's1', path: '/b.txt' }],
        editorDirty: false
      }))
      // 修改 B 草稿
      useSftpStore.getState().updateEditorDraft(keyB, 'B modified', true)
      state = useSftpStore.getState()
      expect(state.editorsByKey[keyB].dirty).toBe(true)
      expect(state.editorsByKey[keyB].content).toBe('B modified')
      expect(state.editorDirty).toBe(true)
      // 切回 A
      useSftpStore.getState().activateEditorTab(keyA)
      state = useSftpStore.getState()
      expect(state.activeEditorKey).toBe(keyA)
      expect(state.editing?.path).toBe('/a.txt')
      expect(state.editing?.content).toBe('A modified')
      expect(state.editing?.dirty).toBe(true)
      expect(state.editorDirty).toBe(true)
      // 验证 B 的草稿完整保留
      expect(state.editorsByKey[keyB].content).toBe('B modified')
      expect(state.editorsByKey[keyB].dirty).toBe(true)
    })

    it('T2: 重复打开已有文件不覆盖已修改的草稿', () => {
      const keyA = fileTabKey('s1', '/a.txt')
      useSftpStore.setState((s) => ({
        openEditorSeq: s.openEditorSeq + 1,
        editing: {
          sessionId: 's1',
          path: '/a.txt',
          content: 'initial',
          encoding: 'utf-8',
          size: 100,
          received: 100,
          loading: false,
          streamId: null,
          rev: 1,
          dirty: false
        },
        editorsByKey: {
          [keyA]: {
            sessionId: 's1',
            path: '/a.txt',
            content: 'initial',
            encoding: 'utf-8',
            size: 100,
            received: 100,
            loading: false,
            streamId: null,
            rev: 1,
            dirty: false
          }
        },
        activeEditorKey: keyA,
        editorTabs: [{ sessionId: 's1', path: '/a.txt' }],
        editorTabActive: true
      }))
      useSftpStore.getState().updateEditorDraft(keyA, 'modified', true)
      const beforeContent = useSftpStore.getState().editorsByKey[keyA].content
      // 模拟重复 openEditor（非 force）
      useSftpStore.getState().activateEditorTab(keyA)
      const state = useSftpStore.getState()
      expect(state.editorsByKey[keyA].content).toBe(beforeContent)
      expect(state.editorsByKey[keyA].dirty).toBe(true)
    })

    it('T3: 关闭脏编辑器触发 editorCloseRequest 而不直接删除', () => {
      const keyA = fileTabKey('s1', '/a.txt')
      useSftpStore.setState((s) => ({
        openEditorSeq: s.openEditorSeq + 1,
        editing: {
          sessionId: 's1',
          path: '/a.txt',
          content: 'dirty',
          encoding: 'utf-8',
          size: 100,
          received: 100,
          loading: false,
          streamId: null,
          rev: 1,
          dirty: true
        },
        editorsByKey: {
          [keyA]: {
            sessionId: 's1',
            path: '/a.txt',
            content: 'dirty',
            encoding: 'utf-8',
            size: 100,
            received: 100,
            loading: false,
            streamId: null,
            rev: 1,
            dirty: true
          }
        },
        activeEditorKey: keyA,
        editorTabs: [{ sessionId: 's1', path: '/a.txt' }],
        editorDirty: true,
        editorCloseRequest: 0
      }))
      useSftpStore.getState().requestCloseEditorTab(keyA)
      const state = useSftpStore.getState()
      expect(state.editorCloseRequest).toBeGreaterThan(0)
      expect(state.editorsByKey[keyA]).toBeDefined()
      expect(state.activeEditorKey).toBe(keyA)
    })

    it('T4: 关闭非脏编辑器直接删除并正确回退激活态', () => {
      const keyA = fileTabKey('s1', '/a.txt')
      const keyB = fileTabKey('s1', '/b.txt')
      useSftpStore.setState((s) => ({
        openEditorSeq: s.openEditorSeq + 1,
        editing: {
          sessionId: 's1',
          path: '/b.txt',
          content: 'B',
          encoding: 'utf-8',
          size: 200,
          received: 200,
          loading: false,
          streamId: null,
          rev: 2,
          dirty: false
        },
        editorsByKey: {
          [keyA]: {
            sessionId: 's1',
            path: '/a.txt',
            content: 'A',
            encoding: 'utf-8',
            size: 100,
            received: 100,
            loading: false,
            streamId: null,
            rev: 1,
            dirty: false
          },
          [keyB]: {
            sessionId: 's1',
            path: '/b.txt',
            content: 'B',
            encoding: 'utf-8',
            size: 200,
            received: 200,
            loading: false,
            streamId: null,
            rev: 2,
            dirty: false
          }
        },
        activeEditorKey: keyB,
        editorTabs: [
          { sessionId: 's1', path: '/a.txt' },
          { sessionId: 's1', path: '/b.txt' }
        ],
        editorDirty: false
      }))
      useSftpStore.getState().closeEditorTab(keyB)
      const state = useSftpStore.getState()
      expect(state.editorsByKey[keyB]).toBeUndefined()
      expect(state.editorTabs).toHaveLength(1)
      expect(state.activeEditorKey).toBe(keyA)
      expect(state.editing?.path).toBe('/a.txt')
    })
  })

  describe('多大日志标签', () => {
    it('T5: 打开大日志后与编辑器标签共存', () => {
      const keyA = fileTabKey('s1', '/a.txt')
      const keyLog = fileTabKey('s1', '/log.txt')
      useSftpStore.setState((s) => ({
        openEditorSeq: s.openEditorSeq + 1,
        editing: {
          sessionId: 's1',
          path: '/a.txt',
          content: 'A',
          encoding: 'utf-8',
          size: 100,
          received: 100,
          loading: false,
          streamId: null,
          rev: 1,
          dirty: false
        },
        editorsByKey: {
          [keyA]: {
            sessionId: 's1',
            path: '/a.txt',
            content: 'A',
            encoding: 'utf-8',
            size: 100,
            received: 100,
            loading: false,
            streamId: null,
            rev: 1,
            dirty: false
          }
        },
        activeEditorKey: keyA,
        editorTabs: [{ sessionId: 's1', path: '/a.txt' }],
        editorDirty: false
      }))
      // 打开大日志
      useSftpStore.setState((s) => ({
        logsByKey: {
          [keyLog]: {
            sessionId: 's1',
            path: '/log.txt',
            lines: ['line1'],
            chars: 5,
            encoding: 'utf-8',
            offset: 0,
            end: 5,
            size: 5,
            mtime: Date.now(),
            loading: false,
            following: false,
            rev: 1,
            lastOp: 'open',
            added: 0
          }
        },
        logTabs: [{ key: keyLog, sessionId: 's1', path: '/log.txt', name: 'log.txt' }],
        activeLogKey: keyLog,
        activeEditorKey: null,
        largeLog: s.logsByKey[keyLog] ?? {
          sessionId: 's1',
          path: '/log.txt',
          lines: ['line1'],
          chars: 5,
          encoding: 'utf-8',
          offset: 0,
          end: 5,
          size: 5,
          mtime: Date.now(),
          loading: false,
          following: false,
          rev: 1,
          lastOp: 'open',
          added: 0
        },
        editorTabActive: false
      }))
      const state = useSftpStore.getState()
      expect(state.activeLogKey).toBe(keyLog)
      expect(state.activeEditorKey).toBeNull()
      expect(state.editorsByKey[keyA]).toBeDefined()
      expect(state.editorTabs).toHaveLength(1)
    })

    it('T6: 关闭大日志标签并正确回退', () => {
      const keyLog1 = fileTabKey('s1', '/log1.txt')
      const keyLog2 = fileTabKey('s1', '/log2.txt')
      useSftpStore.setState({
        logsByKey: {
          [keyLog1]: {
            sessionId: 's1',
            path: '/log1.txt',
            lines: ['a'],
            chars: 1,
            encoding: 'utf-8',
            offset: 0,
            end: 1,
            size: 1,
            mtime: Date.now(),
            loading: false,
            following: false,
            rev: 1,
            lastOp: 'open',
            added: 0
          },
          [keyLog2]: {
            sessionId: 's1',
            path: '/log2.txt',
            lines: ['b'],
            chars: 1,
            encoding: 'utf-8',
            offset: 0,
            end: 1,
            size: 1,
            mtime: Date.now(),
            loading: false,
            following: false,
            rev: 2,
            lastOp: 'open',
            added: 0
          }
        },
        logTabs: [
          { key: keyLog1, sessionId: 's1', path: '/log1.txt', name: 'log1.txt' },
          { key: keyLog2, sessionId: 's1', path: '/log2.txt', name: 'log2.txt' }
        ],
        activeLogKey: keyLog2,
        largeLog: {
          sessionId: 's1',
          path: '/log2.txt',
          lines: ['b'],
          chars: 1,
          encoding: 'utf-8',
          offset: 0,
          end: 1,
          size: 1,
          mtime: Date.now(),
          loading: false,
          following: false,
          rev: 2,
          lastOp: 'open',
          added: 0
        }
      })
      useSftpStore.getState().closeLogTab(keyLog2)
      const state = useSftpStore.getState()
      expect(state.logsByKey[keyLog2]).toBeUndefined()
      expect(state.logTabs).toHaveLength(1)
      expect(state.activeLogKey).toBe(keyLog1)
      expect(state.largeLog?.path).toBe('/log1.txt')
    })
  })

  describe('clearActiveWorkspaceFileTab', () => {
    it('T7: 清除激活态但保留所有已打开标签', () => {
      const keyA = fileTabKey('s1', '/a.txt')
      const keyLog = fileTabKey('s1', '/log.txt')
      useSftpStore.setState({
        editing: {
          sessionId: 's1',
          path: '/a.txt',
          content: 'A',
          encoding: 'utf-8',
          size: 100,
          received: 100,
          loading: false,
          streamId: null,
          rev: 1,
          dirty: false
        },
        editorsByKey: {
          [keyA]: {
            sessionId: 's1',
            path: '/a.txt',
            content: 'A',
            encoding: 'utf-8',
            size: 100,
            received: 100,
            loading: false,
            streamId: null,
            rev: 1,
            dirty: false
          }
        },
        activeEditorKey: keyA,
        editorTabs: [{ sessionId: 's1', path: '/a.txt' }],
        logsByKey: {
          [keyLog]: {
            sessionId: 's1',
            path: '/log.txt',
            lines: ['x'],
            chars: 1,
            encoding: 'utf-8',
            offset: 0,
            end: 1,
            size: 1,
            mtime: Date.now(),
            loading: false,
            following: false,
            rev: 1,
            lastOp: 'open',
            added: 0
          }
        },
        logTabs: [{ key: keyLog, sessionId: 's1', path: '/log.txt', name: 'log.txt' }],
        editorTabActive: true
      })
      useSftpStore.getState().clearActiveWorkspaceFileTab()
      const state = useSftpStore.getState()
      expect(state.activeEditorKey).toBeNull()
      expect(state.activeLogKey).toBeNull()
      expect(state.editorTabActive).toBe(false)
      expect(state.editorsByKey[keyA]).toBeDefined()
      expect(state.editorTabs).toHaveLength(1)
      expect(state.logsByKey[keyLog]).toBeDefined()
      expect(state.logTabs).toHaveLength(1)
    })
  })
})
