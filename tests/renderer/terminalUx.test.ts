import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { resolveShortcuts } from '@/lib/shortcuts'
import {
  decideRightClickAction,
  decideTerminalCopy,
  extractTerminalBuffer,
  extractTerminalLines,
  stepTempFontSize,
  TEMP_FONT_MAX,
  TEMP_FONT_MIN
} from '@/lib/terminalUx'

/*
 * 迁移自 scripts/verify-terminal-ux.cjs（WP1 / WP2 / WP3）。
 * 纯函数直接 import 源码断言；源码护栏读仓库真实文件。
 */

const ROOT = resolve(__dirname, '..', '..')
const SRC_EXTS = new Set(['.ts', '.tsx'])

function walk(dir: string, out: Map<string, string>): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile() && SRC_EXTS.has(extname(entry.name))) out.set(full.toLowerCase(), full)
  }
}

/**
 * 与 scripts/lib/read-module.cjs 同语义：TerminalView.tsx 已拆出同名 terminalView/ 子目录，
 * 只读壳文件会让「必须存在」的护栏假红、「必须不存在」的护栏假绿。
 */
function readModuleSource(rel: string): string {
  const files = new Map<string, string>()
  const primary = join(ROOT, rel)
  if (existsSync(primary) && statSync(primary).isFile()) files.set(primary.toLowerCase(), primary)
  const base = basename(rel, extname(rel))
  const names = new Set([base, base[0].toLowerCase() + base.slice(1)])
  if (base.endsWith('Store') && base.length > 5) {
    const stripped = base.slice(0, -5)
    names.add(stripped[0].toLowerCase() + stripped.slice(1))
  }
  for (const name of names) walk(join(ROOT, dirname(rel), name), files)
  if (files.size === 0) throw new Error(`readModuleSource: missing module ${rel}`)
  return [...files.values()]
    .map((abs) => relative(ROOT, abs).replace(/\\/g, '/'))
    .sort()
    .map((r) => readFileSync(join(ROOT, r), 'utf8'))
    .join('\n')
}

const tvSrc = readModuleSource('src/renderer/src/components/terminal/TerminalView.tsx')

function ev(key: string, { ctrl = false, shift = false, alt = false, meta = false } = {}) {
  return { key, ctrlKey: ctrl, shiftKey: shift, altKey: alt, metaKey: meta }
}

describe('WP1: 右键「发送文件…」', () => {
  test('不再调用 startUpload([]) 被空数组拦截', () => {
    expect(tvSrc).not.toMatch(/startUpload\(\s*\[\s*\]\s*\)/)
  })

  test('走主进程弹框路径 window.api.trzsz.upload(sessionId)', () => {
    expect(tvSrc).toMatch(/window\.api\.trzsz\.upload\(\s*sessionId\s*\)/)
  })
})

describe('WP2: 默认快捷键与智能 Ctrl+C', () => {
  test('默认 terminalCopy === Ctrl+C / terminalPaste === Ctrl+V', () => {
    const defaults = resolveShortcuts(undefined)
    expect(defaults.terminalCopy).toBe('Ctrl+C')
    expect(defaults.terminalPaste).toBe('Ctrl+V')
  })

  test('Ctrl+C 有选区 -> copy', () => {
    expect(decideTerminalCopy(ev('c', { ctrl: true }), 'Ctrl+C', true)).toBe('copy')
  })

  test('Ctrl+C 无选区 -> passthrough（透传 SIGINT）', () => {
    expect(decideTerminalCopy(ev('c', { ctrl: true }), 'Ctrl+C', false)).toBe('passthrough')
  })

  test('默认模式下 Ctrl+Shift+C 不作为兜底复制 -> unmatched', () => {
    expect(decideTerminalCopy(ev('c', { ctrl: true, shift: true }), 'Ctrl+C', true)).toBe('unmatched')
  })

  test('自定义为 Ctrl+Shift+C 时无选区 -> noop（不透传）', () => {
    expect(decideTerminalCopy(ev('c', { ctrl: true, shift: true }), 'Ctrl+Shift+C', false)).toBe('noop')
  })

  test('自定义为 Ctrl+Shift+C 时有选区 -> copy', () => {
    expect(decideTerminalCopy(ev('c', { ctrl: true, shift: true }), 'Ctrl+Shift+C', true)).toBe('copy')
  })

  test('TerminalView 复制后不调用 clearSelection()', () => {
    expect(tvSrc).not.toMatch(/clearSelection\s*\(/)
  })

  test('粘贴快捷键分支调用 e.preventDefault() 防双粘贴', () => {
    expect(tvSrc).toMatch(/matchShortcut\(e,\s*map\.terminalPaste\)[\s\S]{0,200}e\.preventDefault\(\)/)
  })
})

describe('WP3: 右键快速复制粘贴', () => {
  test('关闭右键快速粘贴时永远弹菜单', () => {
    expect(decideRightClickAction(false, false, false)).toBe('menu')
    expect(decideRightClickAction(false, false, true)).toBe('menu')
  })

  test('开启 + 无选区 -> paste', () => {
    expect(decideRightClickAction(true, false, false)).toBe('paste')
  })

  test('开启 + 有选区 -> copy', () => {
    expect(decideRightClickAction(true, false, true)).toBe('copy')
  })

  test('开启 + Shift 键 -> menu', () => {
    expect(decideRightClickAction(true, true, false)).toBe('menu')
    expect(decideRightClickAction(true, true, true)).toBe('menu')
  })
})

describe('WP3: Ctrl+滚轮临时字号', () => {
  test('向上滚（deltaY < 0）字号 +1', () => {
    expect(stepTempFontSize(13.5, -100)).toBe(14.5)
  })

  test('向下滚（deltaY > 0）字号 -1', () => {
    expect(stepTempFontSize(13.5, 100)).toBe(12.5)
  })

  test('上限钳制到 TEMP_FONT_MAX', () => {
    expect(stepTempFontSize(TEMP_FONT_MAX, -100)).toBe(TEMP_FONT_MAX)
  })

  test('下限钳制到 TEMP_FONT_MIN', () => {
    expect(stepTempFontSize(TEMP_FONT_MIN, 100)).toBe(TEMP_FONT_MIN)
  })

  test('deltaY === 0 不变', () => {
    expect(stepTempFontSize(14, 0)).toBe(14)
  })

  test('Ctrl+wheel 在 capture 阶段监听并 stopPropagation', () => {
    expect(tvSrc).toMatch(
      /addEventListener\(\s*'wheel'\s*,\s*onWheel\s*,\s*\{\s*passive:\s*false\s*,\s*capture:\s*true\s*\}\s*\)/
    )
    expect(tvSrc).toMatch(/removeEventListener\(\s*'wheel'\s*,\s*onWheel\s*,\s*\{\s*capture:\s*true\s*\}\s*\)/)
    expect(tvSrc).toMatch(/onWheel[\s\S]{0,200}e\.stopPropagation\(\)/)
  })
})

describe('WP3: 终端缓冲纯文本提取', () => {
  test('拼接续行、保留中间空行、裁掉尾部空白行', () => {
    const exported = extractTerminalLines([
      { text: 'root@box:~# echo hi', isWrapped: false },
      { text: 'very-long-line-part1-', isWrapped: false },
      { text: 'part2-wrapped', isWrapped: true },
      { text: '', isWrapped: false },
      { text: 'after blank', isWrapped: false },
      { text: '', isWrapped: false },
      { text: '   ', isWrapped: false }
    ])
    expect(exported).toBe('root@box:~# echo hi\nvery-long-line-part1-part2-wrapped\n\nafter blank')
  })

  test('extractTerminalBuffer 在下一行 isWrapped=true 时保留行尾空格', () => {
    const lines = [
      { isWrapped: false, translateToString: (trimRight: boolean) => (trimRight ? 'hello' : 'hello ') },
      { isWrapped: true, translateToString: (trimRight: boolean) => (trimRight ? 'world' : 'world   ') }
    ]
    const fakeTerm = {
      buffer: { active: { length: lines.length, getLine: (i: number) => lines[i] } }
    } as unknown as Parameters<typeof extractTerminalBuffer>[0]
    expect(extractTerminalBuffer(fakeTerm)).toBe('hello world')
  })
})
