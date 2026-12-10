import { describe, expect, it } from 'vitest'
import type { ConnStatus } from '@shared/types'
import type { PaneNode } from '@/lib/paneTree'
import { resolveSyncTargets, shouldMarkUnread, type UnreadInput } from '@/lib/tabUnread'

const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const ST = `${ESC}\\`
const ch = (code: number): string => String.fromCharCode(code)

const leaf = (sessionId: string): PaneNode => ({ type: 'leaf', sessionId })
const split = (a: PaneNode, b: PaneNode, dir: 'row' | 'col' = 'row'): PaneNode => ({
  type: 'split',
  id: 's',
  dir,
  ratio: 0.5,
  children: [a, b]
})
type Sess = { id: string; status: ConnStatus }
const sess = (id: string, status: ConnStatus = 'connected'): Sess => ({ id, status })
const hex = (code: number): string => code.toString(16).padStart(4, '0')

describe('resolveSyncTargets', () => {
  const two = split(leaf('a'), leaf('b'))

  it('没有窗格树时只返回自己', () => {
    expect(resolveSyncTargets(undefined, true, [sess('a')], 'a')).toEqual(['a'])
  })

  it('同步开关关闭时只返回自己', () => {
    expect(resolveSyncTargets(two, false, [sess('a'), sess('b')], 'a')).toEqual(['a'])
  })

  it('单叶子树只返回自己，即使 selfId 不是那片叶子', () => {
    expect(resolveSyncTargets(leaf('a'), true, [sess('a')], 'a')).toEqual(['a'])
    expect(resolveSyncTargets(leaf('a'), true, [sess('a')], 'zzz')).toEqual(['zzz'])
  })

  it('selfId 不在当前标签的树里时不广播（不能把字节打进别的标签）', () => {
    expect(resolveSyncTargets(two, true, [sess('a'), sess('b'), sess('c')], 'c')).toEqual(['c'])
  })

  it('全部 connected 时按树的左→右顺序广播', () => {
    expect(resolveSyncTargets(two, true, [sess('a'), sess('b')], 'a')).toEqual(['a', 'b'])
    expect(resolveSyncTargets(two, true, [sess('a'), sess('b')], 'b')).toEqual(['a', 'b'])
  })

  it('输出顺序取决于树而不是 sessions 数组顺序', () => {
    const tree = split(split(leaf('a'), leaf('b')), leaf('c'))
    const sessions = [sess('c'), sess('b'), sess('a')]
    expect(resolveSyncTargets(tree, true, sessions, 'b')).toEqual(['a', 'b', 'c'])
  })

  it('嵌套的行/列混合树按深度优先、先左后右展开', () => {
    const tree = split(split(leaf('a'), leaf('b'), 'col'), split(leaf('c'), leaf('d'), 'col'))
    const sessions = ['a', 'b', 'c', 'd'].map((id) => sess(id))
    expect(resolveSyncTargets(tree, true, sessions, 'c')).toEqual(['a', 'b', 'c', 'd'])
  })

  it.each<ConnStatus>(['connecting', 'disconnected', 'error'])(
    '其他窗格处于 %s 时被丢弃',
    (status) => {
      const tree = split(split(leaf('a'), leaf('b')), leaf('c'))
      const sessions = [sess('a'), sess('b', status), sess('c')]
      expect(resolveSyncTargets(tree, true, sessions, 'a')).toEqual(['a', 'c'])
    }
  )

  it.each<ConnStatus>(['connecting', 'disconnected', 'error'])(
    '自己处于 %s 时仍保留在目标里（否则这一格敲的字会丢）',
    (status) => {
      expect(resolveSyncTargets(two, true, [sess('a', status), sess('b')], 'a')).toEqual([
        'a',
        'b'
      ])
    }
  )

  it('所有其他窗格都不可用时退化为只有自己', () => {
    const sessions = [sess('a'), sess('b', 'disconnected')]
    expect(resolveSyncTargets(two, true, sessions, 'a')).toEqual(['a'])
  })

  it('sessions 里查不到的窗格视为未连接而被丢弃，自己仍保留', () => {
    expect(resolveSyncTargets(two, true, [], 'a')).toEqual(['a'])
    expect(resolveSyncTargets(two, true, [sess('b')], 'b')).toEqual(['b'])
  })

  it('自己不在 sessions 里时也保留，其余已连接的窗格照常广播', () => {
    expect(resolveSyncTargets(two, true, [sess('a')], 'b')).toEqual(['a', 'b'])
  })

  it('sessions 里属于其他标签的会话不会混进结果', () => {
    const sessions = [sess('a'), sess('b'), sess('x'), sess('y')]
    expect(resolveSyncTargets(two, true, sessions, 'a')).toEqual(['a', 'b'])
  })
})

describe('shouldMarkUnread', () => {
  const input = (over: Partial<UnreadInput> = {}): UnreadInput => ({
    isVisibleInActiveTab: false,
    status: 'connected',
    data: 'hello',
    now: 10_000,
    ...over
  })

  describe('前置条件', () => {
    it('后台、已连接、有可见输出、从未离开过 -> 点亮', () => {
      expect(shouldMarkUnread(input())).toBe(true)
    })

    it('在当前激活标签里可见时不点亮', () => {
      expect(shouldMarkUnread(input({ isVisibleInActiveTab: true }))).toBe(false)
    })

    it.each<ConnStatus>(['connecting', 'disconnected', 'error'])('状态为 %s 时不点亮', (status) => {
      expect(shouldMarkUnread(input({ status }))).toBe(false)
    })
  })

  describe('离开时长（graceMs）', () => {
    it('默认 500ms：差值小于阈值不点亮', () => {
      expect(shouldMarkUnread(input({ leftAt: 9_501 }))).toBe(false)
    })

    it('差值恰好等于阈值时点亮（比较是严格小于）', () => {
      expect(shouldMarkUnread(input({ leftAt: 9_500 }))).toBe(true)
    })

    it('刚刚离开（差值 0）不点亮', () => {
      expect(shouldMarkUnread(input({ leftAt: 10_000 }))).toBe(false)
    })

    it('leftAt 晚于 now（时钟回拨）按抖动处理，不点亮', () => {
      expect(shouldMarkUnread(input({ leftAt: 20_000 }))).toBe(false)
    })

    it('leftAt = 0 是合法的时间戳，不等同于「从未离开」', () => {
      expect(shouldMarkUnread(input({ leftAt: 0, now: 100 }))).toBe(false)
      expect(shouldMarkUnread(input({ leftAt: 0, now: 600 }))).toBe(true)
    })

    it('自定义 graceMs 覆盖默认值', () => {
      expect(shouldMarkUnread(input({ leftAt: 9_000, graceMs: 2_000 }))).toBe(false)
      expect(shouldMarkUnread(input({ leftAt: 9_000, graceMs: 1_000 }))).toBe(true)
    })

    it('graceMs = 0 不会被当成缺省值，离开即点亮', () => {
      expect(shouldMarkUnread(input({ leftAt: 10_000, graceMs: 0 }))).toBe(true)
    })

    it('从未离开过（leftAt 缺省）时忽略 graceMs', () => {
      expect(shouldMarkUnread(input({ graceMs: 1e9 }))).toBe(true)
    })

    it('离开时长够了但数据是纯控制序列时仍不点亮', () => {
      expect(shouldMarkUnread(input({ leftAt: 0, data: `${ESC}[2J` }))).toBe(false)
    })
  })

  describe('纯文本与空白', () => {
    it.each(['hello', 'x', '中文输出', 'ok\r\n', '😀', '  a  ', '\n\n$ '])(
      '%j 含可见字符 -> 点亮',
      (data) => {
        expect(shouldMarkUnread(input({ data }))).toBe(true)
      }
    )

    it.each(['', ' ', '   ', '\t', '\r\n', '\n\n\n', ' \t\r\n '])(
      '纯 ASCII 空白 %j -> 不点亮',
      (data) => {
        expect(shouldMarkUnread(input({ data }))).toBe(false)
      }
    )

    it.each([0x00, 0x07, 0x08, 0x1f, 0x7f].map((c): [string, number] => [hex(c), c]))(
      '单个控制字符 U+%s -> 不点亮',
      (_name, code) => {
        expect(shouldMarkUnread(input({ data: ch(code) }))).toBe(false)
      }
    )

    it('0x21（!）是最小的可见 ASCII 字符', () => {
      expect(shouldMarkUnread(input({ data: '!' }))).toBe(true)
    })

    it.each(
      [0xa0, 0x1680, 0x2000, 0x2005, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff].map(
        (c): [string, number] => [hex(c), c]
      )
    )('Unicode 空白 U+%s 单独出现 -> 不点亮', (_name, code) => {
      expect(shouldMarkUnread(input({ data: ch(code) }))).toBe(false)
      expect(shouldMarkUnread(input({ data: ` ${ch(code)}\r\n${ch(code)}` }))).toBe(false)
    })

    it('Unicode 空白夹着真实字符时点亮', () => {
      expect(shouldMarkUnread(input({ data: `${ch(0xa0)}${ch(0x3000)}ok${ch(0xfeff)}` }))).toBe(
        true
      )
    })

    it('空白表之外的邻近码点按可见处理（零宽空格、倒感叹号）', () => {
      expect(shouldMarkUnread(input({ data: ch(0x200b) }))).toBe(true)
      expect(shouldMarkUnread(input({ data: ch(0xa1) }))).toBe(true)
    })
  })

  describe('CSI 序列', () => {
    it.each([
      [`${ESC}[2J`, '清屏'],
      [`${ESC}[H`, '光标归位'],
      [`${ESC}[31m`, '改色'],
      [`${ESC}[0m`, '重置属性'],
      [`${ESC}[1;32;40m`, '多参数 SGR'],
      [`${ESC}[10;5H`, '定位光标'],
      [`${ESC}[?25l`, '私有模式隐藏光标'],
      [`${ESC}[?1049h`, '切换备用屏'],
      [`${ESC}[3~`, '以 ~ 收尾的序列'],
      [`\r${ESC}[K`, '回车 + 清行'],
      [`${ESC}[2J${ESC}[H${ESC}[0m`, '多个序列连用'],
      [`${ESC}[31m${ESC}[0m   `, '改色后只有空白']
    ])('%j（%s）-> 不点亮', (data) => {
      expect(shouldMarkUnread(input({ data }))).toBe(false)
    })

    it('序列后面跟着可见文本时点亮', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}[31mred${ESC}[0m` }))).toBe(true)
      expect(shouldMarkUnread(input({ data: `${ESC}[Khello` }))).toBe(true)
    })

    it('序列夹在空白中间，仍然不点亮', () => {
      expect(shouldMarkUnread(input({ data: ` ${ESC}[2J \n${ESC}[H` }))).toBe(false)
    })

    it('参数里的数字和分号不被当成可见文本', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}[38;2;255;128;0m` }))).toBe(false)
    })

    it('未收尾的 CSI（分片切在中间）按控制符处理', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}[` }))).toBe(false)
      expect(shouldMarkUnread(input({ data: `${ESC}[1;3` }))).toBe(false)
      expect(shouldMarkUnread(input({ data: `${ESC}[?10` }))).toBe(false)
    })

    it('可见文本在未收尾 CSI 之前时仍然点亮', () => {
      expect(shouldMarkUnread(input({ data: `ok${ESC}[1;3` }))).toBe(true)
    })
  })

  describe('OSC / DCS / PM / APC', () => {
    it.each([
      [`${ESC}]0;my title${BEL}`, 'OSC 标题，BEL 收尾'],
      [`${ESC}]0;my title${ST}`, 'OSC 标题，ST 收尾'],
      [`${ESC}]8;;https://example.com${ST}`, 'OSC 8 超链接起点'],
      [`${ESC}Pq#0;2;0;0;0${ST}`, 'DCS'],
      [`${ESC}^private${ST}`, 'PM'],
      [`${ESC}_app cmd${BEL}`, 'APC，BEL 收尾'],
      [`${ESC}]0;t${BEL}${ESC}]0;u${ST}`, '连续两条 OSC']
    ])('%j（%s）-> 不点亮', (data) => {
      expect(shouldMarkUnread(input({ data }))).toBe(false)
    })

    it('标题文字不算输出，收尾之后的文本才算', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}]0;title${BEL}hi` }))).toBe(true)
      expect(shouldMarkUnread(input({ data: `${ESC}]0;title${ST}hi` }))).toBe(true)
    })

    it('未收尾的 OSC 吞到串尾，里面的文字不触发未读', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}]0;partial title` }))).toBe(false)
      expect(shouldMarkUnread(input({ data: `${ESC}]` }))).toBe(false)
    })

    it('OSC 内部出现 ESC 但后面不是 \\ 时不提前收尾，后续文字仍被吞掉', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}]0;abc${ESC}Xdef` }))).toBe(false)
    })
  })

  describe('其他 ESC 序列', () => {
    it.each([
      [`${ESC}7`, '保存光标'],
      [`${ESC}8`, '恢复光标'],
      [`${ESC}M`, '反向换行'],
      [`${ESC}=`, '应用小键盘'],
      [`${ESC}>`, '数字小键盘'],
      [`${ESC}(B`, '字符集指定'],
      [`${ESC})0`, '字符集指定 G1'],
      [`${ESC}#8`, 'DEC 屏幕对齐']
    ])('%j（%s）-> 不点亮', (data) => {
      expect(shouldMarkUnread(input({ data }))).toBe(false)
    })

    it('序列后的字符照常判定', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}(Bhello` }))).toBe(true)
      expect(shouldMarkUnread(input({ data: `${ESC}7${ESC}8` }))).toBe(false)
    })

    it('孤立的尾部 ESC 视为控制符', () => {
      expect(shouldMarkUnread(input({ data: ESC }))).toBe(false)
      expect(shouldMarkUnread(input({ data: ` \n${ESC}` }))).toBe(false)
    })

    it('截断的中间字节序列（ESC 后只有一个中间字节）视为控制符', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}(` }))).toBe(false)
    })

    it('非法转义只丢 ESC，后面的字符照常判定', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}\n` }))).toBe(false)
      expect(shouldMarkUnread(input({ data: `${ESC}\nX` }))).toBe(true)
      expect(shouldMarkUnread(input({ data: `${ESC}中` }))).toBe(true)
      expect(shouldMarkUnread(input({ data: `${ESC}${ch(0x7f)}` }))).toBe(false)
    })

    it('连续两个 ESC：第一个按非法转义丢弃，第二个仍能开启序列', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}${ESC}[2J` }))).toBe(false)
      expect(shouldMarkUnread(input({ data: `${ESC}${ESC}[2Jx` }))).toBe(true)
    })
  })

  describe('大输入', () => {
    it('数十万字节的纯控制序列帧不点亮', () => {
      expect(shouldMarkUnread(input({ data: `${ESC}[2J${ESC}[H`.repeat(50_000) }))).toBe(false)
    })

    it('长串空白之后的第一个可见字符仍能被找到', () => {
      expect(shouldMarkUnread(input({ data: `${' '.repeat(200_000)}x` }))).toBe(true)
    })

    it('超长控制序列帧末尾带一个字符时点亮', () => {
      const frame = `${ESC}[2J${ESC}[H`.repeat(50_000)
      expect(shouldMarkUnread(input({ data: `${frame}$` }))).toBe(true)
    })
  })
})
