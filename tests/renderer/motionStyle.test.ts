import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

/*
 * 动效与样式收敛的静态护栏。
 *
 * scripts/verify-motion.cjs 只能在 Electron 起来后跑（它要读 computed style），
 * 而下面这些是纯文本事实：某个类名全仓还剩几处。放单测里能跟着 test:unit 每次跑，
 * 不必等 CDP 探针，也不会因为本机没装 Electron 就漏检。
 *
 * 判据统一「先剥注释再看」：注释里为了解释历史写法必然会出现被禁的类名
 * （比如「原来写的是 bg-ink/45」），照字面 grep 会假红。
 */

const ROOT = resolve(__dirname, '..', '..')
const SRC = join(ROOT, 'src', 'renderer', 'src')
const STYLE_EXTS = new Set(['.ts', '.tsx', '.css'])

/** 去掉块注释与整行行注释，只留下真的会被浏览器看到的类名 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*\*.*$/gm, '')
}

function collect(dir: string, out: string[]): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collect(full, out)
    else if (entry.isFile() && STYLE_EXTS.has(extname(entry.name))) out.push(full)
  }
}

interface Hit {
  file: string
  line: number
  text: string
}

interface ScannedFile {
  rel: string
  lines: string[]
}

/** 单次扫描并缓存剥注释后的源码行，避免 11 个用例重复扫盘 */
let cachedFiles: ScannedFile[] | null = null
function getScannedFiles(): ScannedFile[] {
  if (cachedFiles) return cachedFiles
  const files: string[] = []
  collect(SRC, files)
  cachedFiles = files.map((abs) => ({
    rel: relative(ROOT, abs).replace(/\\/g, '/'),
    lines: stripComments(readFileSync(abs, 'utf8')).split('\n')
  }))
  return cachedFiles
}

/** 逐行扫描（剥注释后），返回命中的行；用于把违规点直接打出来而不是只说"有几处" */
function findClass(pattern: RegExp): Hit[] {
  const re = new RegExp(pattern.source, pattern.flags.replace('g', ''))
  const hits: Hit[] = []
  for (const { rel, lines } of getScannedFiles()) {
    lines.forEach((text, i) => {
      if (re.test(text)) {
        hits.push({ file: rel, line: i + 1, text: text.trim() })
      }
    })
  }
  return hits
}

function describeHits(hits: Hit[]): string {
  return hits.map((h) => `${h.file}:${h.line}  ${h.text}`).join('\n')
}

describe('动效 token 收敛', () => {
  test('不再出现字面时长 duration-150（统一走 duration-fast）', () => {
    const hits = findClass(/duration-150/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })

  test('跨组件的层级不再用裸整数（z-35/z-[70] 这类）', () => {
    const hits = findClass(/\bz-(35|45|55|57|60|70|80)\b|\bz-\[70\]/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })
})

describe('动效铁律', () => {
  test('没有 transition-all', () => {
    const hits = findClass(/transition-all/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })

  test('组件层禁止散写 backdrop-filter / backdrop-blur（仅 styles/index.css 液态玻璃白名单例外）', () => {
    const hits = findClass(/backdrop-(filter|blur)/).filter(
      (h) => h.file !== 'src/renderer/src/styles/index.css'
    )
    expect(hits, describeHits(hits)).toHaveLength(0)
  })

  test('没有悬停缩放（scale-110 这类）', () => {
    const hits = findClass(/hover:scale-\d/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })

  test('没有任意像素字号 text-[Npx]', () => {
    const hits = findClass(/text-\[\d+px\]/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })
})

describe('颜色语义化', () => {
  test('没有硬编码的 text-white / text-black / bg-white', () => {
    const hits = findClass(/text-white\b|text-black\b|bg-white\b/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })

  test('遮罩不再用主题 ink（暗色下会变白）', () => {
    const hits = findClass(/bg-ink\/\d/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })
})

describe('进度条与状态点', () => {
  test('进度条不再用 transition-[width]（宽度是布局属性，每帧重排）', () => {
    const hits = findClass(/transition-\[width\]/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })

  test('状态点只用 animate-pulse-soft，不用 Tailwind 原生 animate-pulse', () => {
    const hits: Hit[] = []
    for (const { rel, lines } of getScannedFiles()) {
      lines.forEach((text, i) => {
        // \banimate-pulse\b 会连带命中 animate-pulse-soft，先把后者抹掉再判
        if (/\banimate-pulse\b/.test(text.replace(/animate-pulse-soft/g, ''))) {
          hits.push({ file: rel, line: i + 1, text: text.trim() })
        }
      })
    }
    expect(hits, describeHits(hits)).toHaveLength(0)
  })

  test('浮层圆角统一到 --radius-lg，不再写 rounded-xl', () => {
    const hits = findClass(/rounded-xl/)
    expect(hits, describeHits(hits)).toHaveLength(0)
  })
})
