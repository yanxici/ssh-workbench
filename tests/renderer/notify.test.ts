import { describe, it, expect } from 'vitest'
import {
  HEURISTIC_IDLE_MS,
  NOTIFY_KINDS,
  addMuted,
  buildNotifyText,
  heuristicHit,
  isMuted,
  normalizeNotifyPrefs,
  planNotify,
  removeMuted,
  type NotifyPrefs,
  type NotifyRequest
} from '@/lib/notifyPlan'

/** 全开偏好：最"吵"的配置，任何一层判定没生效都会漏出通知 */
const ALL_ON: NotifyPrefs = {
  enabled: true,
  system: true,
  sound: true,
  heuristic: true,
  mutedConnectionIds: []
}

const req = (over: Partial<NotifyRequest> = {}): NotifyRequest => ({
  kind: 'batch',
  title: '批量执行完成',
  ...over
})

describe('notify', () => {
  describe('isMuted', () => {
    it('A1 列表内含该连接 → 静音', () => {
      expect(isMuted(['a', 'b'], 'a')).toBe(true)
    })

    it('A2 列表内不含 → 不静音', () => {
      expect(isMuted(['a', 'b'], 'c')).toBe(false)
    })

    it('A3 空列表 → 不静音', () => {
      expect(isMuted([], 'a')).toBe(false)
    })

    it('A4 undefined → 不静音', () => {
      expect(isMuted(undefined, 'a')).toBe(false)
    })

    it('A5 没有连接 id → 永远不静音', () => {
      expect(isMuted([''], undefined)).toBe(false)
    })
  })

  describe('planNotify 顺序', () => {
    it('B1 总开关关掉 → 一律不发', () => {
      expect(planNotify(req(), { prefs: { ...ALL_ON, enabled: false }, focused: false })).toEqual({
        channel: 'none',
        reason: 'disabled'
      })
    })

    it('B2 空标题 → 不发', () => {
      expect(planNotify(req({ title: '   ' }), { prefs: ALL_ON, focused: false })).toEqual({
        channel: 'none',
        reason: 'empty-title'
      })
    })

    it('B3 窗口聚焦 → 只发应用内 toast', () => {
      expect(planNotify(req(), { prefs: ALL_ON, focused: true })).toEqual({
        channel: 'toast',
        reason: 'focused'
      })
    })

    it('B4 窗口失焦且开系统通知 → 发系统通知', () => {
      expect(planNotify(req(), { prefs: ALL_ON, focused: false })).toEqual({
        channel: 'system',
        reason: 'unfocused'
      })
    })

    it('B5 失焦但关了系统通知 → 退回 toast', () => {
      expect(planNotify(req(), { prefs: { ...ALL_ON, system: false }, focused: false })).toEqual({
        channel: 'toast',
        reason: 'system-off'
      })
    })
  })

  describe('静音与聚焦的优先级', () => {
    const prefs: NotifyPrefs = { ...ALL_ON, mutedConnectionIds: ['conn-1'] }

    it('C1 静音 + 失焦 → 不弹系统通知', () => {
      expect(planNotify(req({ connectionId: 'conn-1' }), { prefs, focused: false })).toEqual({
        channel: 'none',
        reason: 'muted'
      })
    })

    it('C2 静音 + 聚焦 → 也不弹 toast', () => {
      expect(planNotify(req({ connectionId: 'conn-1' }), { prefs, focused: true })).toEqual({
        channel: 'none',
        reason: 'muted'
      })
    })

    it('C3 没静音的另一台 → 照常弹', () => {
      expect(planNotify(req({ connectionId: 'conn-2' }), { prefs, focused: false })).toEqual({
        channel: 'system',
        reason: 'unfocused'
      })
    })

    it('C4 静音优先于 system-off 回落', () => {
      expect(
        planNotify(req({ connectionId: 'conn-1' }), {
          prefs: { ...prefs, system: false },
          focused: false
        })
      ).toEqual({ channel: 'none', reason: 'muted' })
    })
  })

  describe('启发式判定', () => {
    const t = 100000

    it('D1 静默 1.6s 且窗口在后台 → 命中', () => {
      expect(
        heuristicHit({ now: t + 1600, lastOutputAt: t, notifiedAt: 0, prefs: ALL_ON })
      ).toBe(true)
    })

    it('D2 启发式关掉（默认）→ 不命中', () => {
      expect(
        heuristicHit({
          now: t + 1600,
          lastOutputAt: t,
          notifiedAt: 0,
          prefs: { ...ALL_ON, heuristic: false }
        })
      ).toBe(false)
    })

    it('D3 只静默 1s → 未到阈值不命中', () => {
      expect(
        heuristicHit({ now: t + 1000, lastOutputAt: t, notifiedAt: 0, prefs: ALL_ON })
      ).toBe(false)
    })

    it('D4 这一轮已经提醒过 → 不重复命中', () => {
      expect(
        heuristicHit({ now: t + 3000, lastOutputAt: t, notifiedAt: t + 500, prefs: ALL_ON })
      ).toBe(false)
    })

    it('D5 提醒过之后又有新输出、再静默 → 允许再提醒一次', () => {
      expect(
        heuristicHit({ now: t + 4000, lastOutputAt: t + 2000, notifiedAt: t + 500, prefs: ALL_ON })
      ).toBe(true)
    })

    it('D6 从没输出过的会话 → 不判定', () => {
      expect(
        heuristicHit({ now: t + 9000, lastOutputAt: 0, notifiedAt: 0, prefs: ALL_ON })
      ).toBe(false)
    })

    it('D7 总开关关掉 → 启发式也不命中', () => {
      expect(
        heuristicHit({
          now: t + 1600,
          lastOutputAt: t,
          notifiedAt: 0,
          prefs: { ...ALL_ON, enabled: false }
        })
      ).toBe(false)
    })

    it('D8 阈值写死 1.5s', () => {
      expect(HEURISTIC_IDLE_MS).toBe(1500)
    })
  })

  describe('静音列表增删', () => {
    it('E1 空列表加一项', () => {
      expect(addMuted(undefined, 'x')).toEqual(['x'])
    })

    it('E2 重复添加不产生重复项', () => {
      expect(addMuted(['x'], 'x')).toEqual(['x'])
    })

    it('E3 脏数据被清洗后再追加', () => {
      expect(addMuted(['a', '', null, 'b'] as unknown as string[], 'c')).toEqual(['a', 'b', 'c'])
    })

    it('E4 删除命中项', () => {
      expect(removeMuted(['a', 'b'], 'a')).toEqual(['b'])
    })

    it('E5 删除不存在的项 → 原样返回', () => {
      expect(removeMuted(['a'], 'zzz')).toEqual(['a'])
    })

    it('E6 undefined → 空数组', () => {
      expect(removeMuted(undefined, 'a')).toEqual([])
    })
  })

  describe('normalizeNotifyPrefs 老配置兜底', () => {
    it('F1 无配置 → 默认（system 开、sound/heuristic 关）', () => {
      expect(normalizeNotifyPrefs(undefined)).toEqual({
        enabled: true,
        system: true,
        sound: false,
        heuristic: false,
        mutedConnectionIds: []
      })
    })

    it('F2 字符串 "false" 不被当成真值', () => {
      expect(normalizeNotifyPrefs({ sound: 'false' }).sound).toBe(false)
    })

    it('F3 非布尔值回落默认 true', () => {
      expect(normalizeNotifyPrefs({ enabled: 0 }).enabled).toBe(true)
    })

    it('F4 非数组 → 空数组（不能崩）', () => {
      expect(normalizeNotifyPrefs({ mutedConnectionIds: 'x' }).mutedConnectionIds).toEqual([])
    })

    it('F5 去重 + 去空白', () => {
      expect(
        normalizeNotifyPrefs({ mutedConnectionIds: ['a', 'a', '', '  ', 'b'] }).mutedConnectionIds
      ).toEqual(['a', 'b'])
    })

    it('F6 null → 全部回落默认', () => {
      expect(normalizeNotifyPrefs(null).enabled).toBe(true)
    })
  })

  describe('buildNotifyText 截断与折叠', () => {
    it('G1-G3 标题截到 120 字、正文截到 300 字，截断补省略号', () => {
      const long = 'x'.repeat(400)
      const r = buildNotifyText({ kind: 'batch', title: long, detail: long })
      expect(r.title.length).toBe(120)
      expect(r.body.length).toBe(300)
      expect(r.title.endsWith('…')).toBe(true)
    })

    it('G4 空白折叠成一个空格', () => {
      expect(buildNotifyText({ kind: 'batch', title: '  a \n\n  b  ' }).title).toBe('a b')
    })

    it('G5 无 detail → 空正文', () => {
      expect(buildNotifyText({ kind: 'batch', title: 'ok' }).body).toBe('')
    })
  })

  describe('类别表', () => {
    it('H1 八类任务事件', () => {
      expect(NOTIFY_KINDS.length).toBe(8)
    })

    it.each(['batch', 'diag', 'firmware', 'sftp', 'discover', 'tftp', 'heuristic'])(
      'H2 类别表含 %s',
      (kind) => {
        expect(NOTIFY_KINDS).toContain(kind)
      }
    )
  })
})
