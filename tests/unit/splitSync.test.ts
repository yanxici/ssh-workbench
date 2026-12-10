import type { ConnStatus } from '@shared/types'
import type { PaneNode } from '@/lib/paneTree'
import { resolveSyncTargets, shouldMarkUnread, type UnreadInput } from '@/lib/tabUnread'
import { describe, expect, it } from 'vitest'

let splitSeq = 0

function leaf(sessionId: string): PaneNode {
  return { type: 'leaf', sessionId }
}

function split(a: PaneNode, b: PaneNode): PaneNode {
  splitSeq += 1
  return { type: 'split', id: `s-${splitSeq}`, dir: 'row', ratio: 0.5, children: [a, b] }
}

function conn(id: string): { id: string; status: ConnStatus } {
  return { id, status: 'connected' }
}

function disc(id: string): { id: string; status: ConnStatus } {
  return { id, status: 'disconnected' }
}

describe('splitSync', () => {
  describe('resolveSyncTargets', () => {
    // 三格：a/b 连上、c 断线
    const tri = split(leaf('a'), split(leaf('b'), leaf('c')))

    it('同步关闭、单窗格或无树时强制只返回 [selfId]', () => {
      expect(resolveSyncTargets(tri, false, [conn('a'), conn('b'), conn('c')], 'a')).toEqual(['a'])
      expect(resolveSyncTargets(leaf('a'), true, [conn('a'), conn('b')], 'a')).toEqual(['a'])
      expect(resolveSyncTargets(undefined, true, [conn('a'), conn('b')], 'a')).toEqual(['a'])
    })

    it('只广播给当前树内 connected 叶子，保持树序且保留 self 自身', () => {
      // A4 只广播给 connected 叶子
      expect(resolveSyncTargets(tri, true, [conn('a'), conn('b'), disc('c')], 'a')).toEqual([
        'a',
        'b'
      ])
      // A4b 焦点在 b 上，顺序仍是树序（a 在前）
      expect(resolveSyncTargets(tri, true, [conn('a'), conn('b'), disc('c')], 'b')).toEqual([
        'a',
        'b'
      ])
      // A4c 焦点自己断线时仍排在最前，否则当前格敲的字会丢
      expect(resolveSyncTargets(tri, true, [disc('a'), conn('b'), conn('c')], 'a')).toEqual([
        'a',
        'b',
        'c'
      ])
      // A5 三格全连
      expect(resolveSyncTargets(tri, true, [conn('a'), conn('b'), conn('c')], 'b')).toEqual([
        'a',
        'b',
        'c'
      ])
    })

    it('隔离跨标签会话、未知状态与 connecting，并支持四格上限全连', () => {
      // A6 不含其他标签的会话
      expect(
        resolveSyncTargets(tri, true, [conn('a'), conn('b'), disc('c'), conn('z')], 'a')
      ).toEqual(['a', 'b'])
      // A7 树里有但 sessions 里缺失（未知状态）被排除
      expect(resolveSyncTargets(tri, true, [conn('a'), conn('b')], 'a')).toEqual(['a', 'b'])
      // A8 connecting 不参与广播
      expect(
        resolveSyncTargets(tri, true, [conn('a'), { id: 'b', status: 'connecting' }, disc('c')], 'a')
      ).toEqual(['a'])
      // A9 self 不属于这棵树时只回自己
      expect(resolveSyncTargets(tri, true, [conn('a'), conn('b'), conn('c')], 'z')).toEqual(['z'])
      // A10 四格（上限）全连
      const quad = split(split(leaf('a'), leaf('b')), split(leaf('c'), leaf('d')))
      expect(
        resolveSyncTargets(quad, true, [conn('a'), conn('b'), conn('c'), conn('d')], 'c')
      ).toEqual(['a', 'b', 'c', 'd'])
    })
  })

  describe('shouldMarkUnread', () => {
    const base: UnreadInput = {
      isVisibleInActiveTab: false,
      status: 'connected',
      data: 'make: done',
      now: 100000,
      leftAt: 90000
    }

    it('当前可见、离开不足 graceMs 或非 connected 状态不标记未读', () => {
      // B1 正在看的标签永不记未读
      expect(shouldMarkUnread({ ...base, isVisibleInActiveTab: true })).toBe(false)
      // B2 刚离开不到 500ms（切标签抖动）
      expect(shouldMarkUnread({ ...base, leftAt: 99700 })).toBe(false)
      // B3 离开够久且有可见文本
      expect(shouldMarkUnread(base)).toBe(true)
      // B7 leftAt 缺失时直接记账
      expect(shouldMarkUnread({ ...base, leftAt: undefined })).toBe(true)
      // B8/B8b 自定义 graceMs
      expect(shouldMarkUnread({ ...base, leftAt: 99400, graceMs: 1000 })).toBe(false)
      expect(shouldMarkUnread({ ...base, leftAt: 99000, graceMs: 1000 })).toBe(true)
      // B12 恰好 500ms 算离开够久
      expect(shouldMarkUnread({ ...base, leftAt: 99500 })).toBe(true)
      // B9/B9b/B9c 非 connected 状态不记账
      expect(shouldMarkUnread({ ...base, status: 'disconnected', leftAt: undefined })).toBe(false)
      expect(shouldMarkUnread({ ...base, status: 'error', leftAt: undefined })).toBe(false)
      expect(shouldMarkUnread({ ...base, status: 'connecting', leftAt: undefined })).toBe(false)
    })

    it('剥离 ANSI/OSC/光标控制与纯空白不误报，含可见文本时照常记账', () => {
      // B4 纯 ANSI 控制序列
      expect(
        shouldMarkUnread({ ...base, data: '\u001B[0m\u001B[2J\u001B[H\u001B[1;32m\u001B[0m' })
      ).toBe(false)
      // B5 纯空白与回车
      expect(shouldMarkUnread({ ...base, data: '\r\n   \r\n\t\r' })).toBe(false)
      // B6 空串
      expect(shouldMarkUnread({ ...base, data: '' })).toBe(false)
      // B10 带色文本仍记账
      expect(shouldMarkUnread({ ...base, data: '\u001B[32mDone\u001B[0m\r\n' })).toBe(true)
      // B11 只有 OSC 标题不误报
      expect(shouldMarkUnread({ ...base, data: '\u001B]0;root@host: ~\u0007' })).toBe(false)
      // B13 只有光标移动序列不误报
      expect(shouldMarkUnread({ ...base, data: '\u001B[10;20H\u001B[K' })).toBe(false)
      // B14 制表符 + 文本仍记账
      expect(shouldMarkUnread({ ...base, data: '\tOK\r\n' })).toBe(true)
    })
  })
})
