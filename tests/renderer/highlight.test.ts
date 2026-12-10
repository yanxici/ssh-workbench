import { describe, it, expect } from 'vitest'
import {
  DEFAULT_RULES,
  MAX_RULES,
  assessPattern,
  compileRules,
  createLineSplitter,
  matchRule,
  mergeHighlightRules,
  normalizeHighlight,
  parseHighlightImport,
  sanitizeColor,
  sanitizeFlags,
  stripAnsi,
  type HighlightRule,
  type OutputHighlightPrefs
} from '@/lib/highlight'

const ESC = '\x1b'

const rule = (over: Partial<HighlightRule> & Pick<HighlightRule, 'id' | 'pattern'>): HighlightRule => ({
  name: over.id.toUpperCase(),
  flags: '',
  enabled: true,
  ...over
})

describe('highlight', () => {
  describe('stripAnsi', () => {
    it('A1 CSI 颜色被剥掉', () => {
      expect(stripAnsi(ESC + '[31merror' + ESC + '[0m')).toBe('error')
    })

    it('A2 多参 CSI 被剥掉', () => {
      expect(stripAnsi(ESC + '[1;38;5;196mwarn' + ESC + '[m')).toBe('warn')
    })

    it('A3 着色拆开的单词还原', () => {
      expect(stripAnsi('e' + ESC + '[1mr' + ESC + '[0mror')).toBe('error')
    })

    it('A4 OSC(BEL 结尾) 被剥掉', () => {
      expect(stripAnsi(ESC + ']0;title' + '\x07text')).toBe('text')
    })

    it('A5 OSC(ST 结尾) 超链接被剥掉', () => {
      expect(
        stripAnsi(ESC + ']8;;http://x' + ESC + '\\link' + ESC + ']8;;' + ESC + '\\')
      ).toBe('link')
    })

    it('A6 tab 保留', () => {
      expect(stripAnsi('a\tb')).toBe('a\tb')
    })

    it('A7 \\r 被丢弃', () => {
      expect(stripAnsi('a\rb')).toBe('ab')
    })

    it('A8 字符集切换序列被剥掉', () => {
      expect(stripAnsi(ESC + '(0lqk' + ESC + '(B')).toBe('lqk')
    })

    it('A9 多字节字符不被破坏', () => {
      expect(stripAnsi('中文' + ESC + '[32m正常' + ESC + '[0m')).toBe('中文正常')
    })

    it('A10 只有序列时输出空串', () => {
      expect(stripAnsi(ESC + '[999A')).toBe('')
    })

    it('A11 BEL 被丢弃', () => {
      expect(stripAnsi('a\x07b')).toBe('ab')
    })
  })

  describe('createLineSplitter', () => {
    it('B1-B4 CRLF 按换行处理，缓冲保留未完成行并跨帧拼成一行', () => {
      const s = createLineSplitter()
      expect(s.feed('one\r\ntwo\r\n')).toEqual(['one', 'two'])
      expect(s.feed('partial')).toEqual([])
      expect(s.pending).toBe('partial')
      expect(s.feed(' end\n')).toEqual(['partial end'])
    })

    it('B5 进度条重绘只产出一行', () => {
      const s = createLineSplitter()
      // 10 次 \r 重绘 + 最后换行 → 只应产出一行（最后一次内容）
      let bar = ''
      for (let i = 1; i <= 10; i++) bar += '\r' + i * 10 + '%'
      bar += '\n'
      expect(s.feed(bar)).toEqual(['100%'])
    })

    it('B6 产出的行已剥 ANSI', () => {
      const s = createLineSplitter()
      expect(s.feed(ESC + '[31mred' + ESC + '[0m\n')).toEqual(['red'])
    })

    it('B7-B8 超长行仍产出一行且被截断到缓冲上限', () => {
      const s = createLineSplitter()
      const lines = s.feed('x'.repeat(9000) + '\n')
      expect(lines.length).toBe(1)
      expect(lines[0].length).toBeLessThanOrEqual(8192)
    })

    it('B9 连续空行各算一行', () => {
      const s = createLineSplitter()
      expect(s.feed('\n\n')).toEqual(['', ''])
    })
  })

  describe('sanitizeFlags / sanitizeColor', () => {
    it('C1 g 被去掉', () => {
      expect(sanitizeFlags('gi')).toBe('i')
    })

    it('C2 y 被去掉，imsu 保留并排序', () => {
      expect(sanitizeFlags('yims')).toBe('ims')
    })

    it('C3 非法标志被清空', () => {
      expect(sanitizeFlags('xq')).toBe('')
    })

    it('C4 undefined 返回空串', () => {
      expect(sanitizeFlags(undefined)).toBe('')
    })

    it('C5 合法 6 位色保留', () => {
      expect(sanitizeColor('#AABBCC')).toBe('#AABBCC')
    })

    it('C6 前后空白被裁剪', () => {
      expect(sanitizeColor('  #123abc ')).toBe('#123abc')
    })

    it('C7 3 位简写不被接受', () => {
      expect(sanitizeColor('#abc')).toBeUndefined()
    })

    it('C8 rgba 不被接受', () => {
      expect(sanitizeColor('rgba(1,2,3,0.5)')).toBeUndefined()
    })

    it('C9 颜色名不被接受', () => {
      expect(sanitizeColor('red')).toBeUndefined()
    })

    it('C10 undefined 返回 undefined', () => {
      expect(sanitizeColor(undefined)).toBeUndefined()
    })
  })

  describe('compileRules', () => {
    it('D1-D3 默认规则无编译错误、两条都被编译且带色值', () => {
      const { compiled, errors } = compileRules(DEFAULT_RULES)
      expect(errors.length).toBe(0)
      expect(compiled.length).toBe(2)
      expect(compiled.every((r) => r.background && r.foreground)).toBe(true)
    })

    it('D4-D5 两条坏规则各报错，只有合法的被编译', () => {
      const bad = compileRules([
        rule({ id: 'a', name: 'A', pattern: '(' }),
        rule({ id: 'b', name: 'B', pattern: '' }),
        rule({ id: 'c', name: 'C', pattern: 'ok' })
      ])
      expect(bad.errors.length).toBe(2)
      expect(bad.compiled.length).toBe(1)
    })

    it('D6-D7 关闭的规则不参与编译也不报错', () => {
      const disabled = compileRules([rule({ id: 'a', name: 'A', pattern: 'x', enabled: false })])
      expect(disabled.compiled.length).toBe(0)
      expect(disabled.errors.length).toBe(0)
    })

    it('D8-D9 超长正则被拒且报错文案可读', () => {
      const tooLong = compileRules([rule({ id: 'a', name: 'A', pattern: 'x'.repeat(600) })])
      expect(tooLong.errors.length).toBe(1)
      expect(tooLong.errors[0].message).toMatch(/过长/)
    })

    it('D10 规则条数被夹到上限', () => {
      const many = compileRules(
        Array.from({ length: 80 }, (_, i) => rule({ id: 'r' + i, name: 'R' + i, pattern: 'p' + i }))
      )
      expect(many.compiled.length).toBe(MAX_RULES)
    })
  })

  describe('matchRule', () => {
    const { compiled } = compileRules(DEFAULT_RULES)

    it('E1 error 命中', () => {
      expect(matchRule(compiled, 'tar: /x: Cannot open: Permission denied')?.id).toBe(
        'builtin-error'
      )
    })

    it('E2 warn 命中（大小写不敏感）', () => {
      expect(matchRule(compiled, 'WARNING: low memory')?.id).toBe('builtin-warn')
    })

    it('E3 普通输出不命中', () => {
      expect(matchRule(compiled, 'compile finished ok')).toBeNull()
    })

    it('E4-E5 连续两次匹配同一规则都命中（无 lastIndex 残留）', () => {
      expect(matchRule(compiled, 'error')?.id).toBe('builtin-error')
      expect(matchRule(compiled, 'error')?.id).toBe('builtin-error')
    })

    it('E6 空行不匹配', () => {
      expect(matchRule(compiled, '')).toBeNull()
    })

    it('E7 多条命中以先定义的为准', () => {
      const order = compileRules([
        rule({ id: 'first', name: '1', pattern: 'foo' }),
        rule({ id: 'second', name: '2', pattern: 'foo' })
      ])
      expect(matchRule(order.compiled, 'foo bar')?.id).toBe('first')
    })
  })

  describe('assessPattern', () => {
    it('F1 嵌套量词被警告', () => {
      expect(assessPattern('(a+)+').level).toBe('warn')
    })

    it('F2 多个 .* 被警告', () => {
      expect(assessPattern('.*.*').level).toBe('warn')
    })

    it('F3 可选组重复被警告', () => {
      expect(assessPattern('(a?)*').level).toBe('warn')
    })

    it('F4 普通正则不警告', () => {
      expect(assessPattern('\\b(error|fail)\\b').level).toBe('ok')
    })

    it('F5 空串不警告', () => {
      expect(assessPattern('').level).toBe('ok')
    })

    it('F6 警告带原因', () => {
      const risk = assessPattern('(a+)+')
      expect(Array.isArray(risk.reasons)).toBe(true)
      expect(risk.reasons.length).toBeGreaterThan(0)
    })
  })

  describe('normalizeHighlight', () => {
    it('G1-G2 缺省开启且带两条内置规则', () => {
      const d = normalizeHighlight(undefined)
      expect(d.enabled).toBe(true)
      expect(d.rules.length).toBe(2)
    })

    it('G3 用户清空后不被塞回默认规则', () => {
      expect(normalizeHighlight({ enabled: true, rules: [] }).rules.length).toBe(0)
    })

    it('G4 enabled:false 被保留', () => {
      expect(normalizeHighlight({ enabled: false, rules: [] }).enabled).toBe(false)
    })

    it('G5-G10 脏数据被清洗：丢弃无 pattern 条目、补 id、清非法标志与颜色', () => {
      const dirty = normalizeHighlight({
        enabled: true,
        rules: [
          { id: '', pattern: 'x', flags: 'gy', enabled: true, background: 'red', foreground: '#00FF00' },
          { pattern: 'y' },
          { notAPattern: 1 }
        ]
      } as unknown as OutputHighlightPrefs)
      expect(dirty.rules.length).toBe(2)
      expect(dirty.rules[0].id).toBe('rule-0')
      expect(dirty.rules[0].flags).toBe('')
      expect(dirty.rules[0].background).toBeUndefined()
      expect(dirty.rules[0].foreground).toBe('#00FF00')
      expect(dirty.rules[1].enabled).toBe(true)
    })

    it('G11 条数被夹到上限', () => {
      const capped = normalizeHighlight({
        enabled: true,
        rules: Array.from({ length: 80 }, (_, i) => ({ id: 'r' + i, pattern: 'p', enabled: true }))
      } as unknown as OutputHighlightPrefs)
      expect(capped.rules.length).toBe(MAX_RULES)
    })
  })

  describe('parseHighlightImport', () => {
    it('H1 null 返回 null', () => {
      expect(parseHighlightImport(null)).toBeNull()
    })

    it('H2 缺 rules 字段的对象返回 null', () => {
      expect(parseHighlightImport({ version: 1 })).toBeNull()
    })

    it('H3 非对象/数组返回 null', () => {
      expect(parseHighlightImport('not-json-obj')).toBeNull()
    })

    it('H4-H9 包装对象：仅保留有效条目、统计无效数、剥离 g、清洗颜色', () => {
      const wrapped = parseHighlightImport({
        version: 1,
        exportedAt: 123,
        rules: [
          {
            id: 'a',
            name: 'A',
            pattern: 'err',
            flags: 'gi',
            enabled: true,
            background: '#112233',
            foreground: 'bad'
          },
          { name: 'no-pattern' },
          null
        ]
      })
      expect(wrapped).not.toBeNull()
      expect(wrapped?.rules.length).toBe(1)
      expect(wrapped?.invalid).toBe(2)
      expect(wrapped?.rules[0].flags).toBe('i')
      expect(wrapped?.rules[0].background).toBe('#112233')
      expect(wrapped?.rules[0].foreground).toBeUndefined()
    })

    it('H10 兼容纯规则数组且默认启用', () => {
      const bare = parseHighlightImport([{ pattern: 'warn', flags: 'i' }])
      expect(bare).not.toBeNull()
      expect(bare?.rules.length).toBe(1)
      expect(bare?.rules[0].enabled).toBe(true)
    })
  })

  describe('mergeHighlightRules', () => {
    const existing: HighlightRule[] = [
      rule({ id: 'r1', name: '旧一', pattern: 'err', flags: 'i' }),
      rule({ id: 'r2', name: '旧二', pattern: 'warn', flags: 'i' })
    ]

    it('H11-H15 merge 按 pattern+flags 去重，id 冲突时重命名，所有 id 唯一', () => {
      const incoming: HighlightRule[] = [
        rule({ id: 'r1', name: '重复', pattern: 'err', flags: 'i' }),
        rule({ id: 'r2', name: '新规但撞ID', pattern: 'fatal', flags: 'i' }),
        rule({ id: 'r3', name: '同词不同flag', pattern: 'err', flags: '' })
      ]
      const merged = mergeHighlightRules(existing, incoming, 'merge')
      expect(merged.added).toBe(2)
      expect(merged.skipped).toBe(1)
      expect(merged.truncated).toBe(0)
      expect(merged.rules.length).toBe(4)
      expect(new Set(merged.rules.map((r) => r.id)).size).toBe(4)
    })

    it('H16-H18 merge 超上限夹到 MAX_RULES 并记录截断条数', () => {
      const nearFull = Array.from({ length: MAX_RULES - 1 }, (_, i) =>
        rule({ id: 'e' + i, name: 'E' + i, pattern: 'p' + i })
      )
      const overflow = mergeHighlightRules(
        nearFull,
        [
          rule({ id: 'n1', name: 'N1', pattern: 'new1' }),
          rule({ id: 'n2', name: 'N2', pattern: 'new2' }),
          rule({ id: 'n3', name: 'N3', pattern: 'new3' })
        ],
        'merge'
      )
      expect(overflow.rules.length).toBe(MAX_RULES)
      expect(overflow.added).toBe(1)
      expect(overflow.truncated).toBe(2)
    })

    it('H19-H23 replace 整表替换、夹到上限、重复 id 自动补唯一后缀', () => {
      const replaced = mergeHighlightRules(
        existing,
        Array.from({ length: MAX_RULES + 5 }, (_, i) =>
          rule({ id: 'dup', name: 'R' + i, pattern: 'x' + i })
        ),
        'replace'
      )
      expect(replaced.rules.length).toBe(MAX_RULES)
      expect(replaced.added).toBe(MAX_RULES)
      expect(replaced.skipped).toBe(0)
      expect(replaced.truncated).toBe(5)
      expect(new Set(replaced.rules.map((r) => r.id)).size).toBe(MAX_RULES)
    })
  })
})
