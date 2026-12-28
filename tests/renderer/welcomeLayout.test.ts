import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.cwd()
const RENDERER_ROOT = join(ROOT, 'src/renderer/src')
const WELCOME_REL = 'src/renderer/src/components/layout/WelcomeQuickLaunch.tsx'

function listTsx(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listTsx(full))
    else if (entry.name.endsWith('.tsx')) out.push(full)
  }
  return out
}

/**
 * 提取所有 className 属性的值（同时支持 "..." / '...' / {`...`} / {'...'}），
 * 用于逐元素检查类名组合，避免把不同元素上的类名误拼到一起。
 */
function extractClassNames(source: string): string[] {
  const out: string[] = []
  const marker = 'className='
  let idx = source.indexOf(marker)
  while (idx >= 0) {
    const i = idx + marker.length
    const ch = source[i]
    if (ch === '"' || ch === "'") {
      const end = source.indexOf(ch, i + 1)
      if (end > i) {
        out.push(source.slice(i + 1, end))
        idx = source.indexOf(marker, end + 1)
        continue
      }
    } else if (ch === '{') {
      let depth = 0
      let j = i
      for (; j < source.length; j++) {
        if (source[j] === '{') depth++
        else if (source[j] === '}') {
          depth--
          if (depth === 0) break
        }
      }
      out.push(source.slice(i, j + 1))
      idx = source.indexOf(marker, j + 1)
      continue
    }
    idx = source.indexOf(marker, i + 1)
  }
  return out
}

function tokens(value: string): string[] {
  return value.match(/[A-Za-z0-9_:[\]@/.-]+/g) ?? []
}

describe('欢迎页布局回归守卫', () => {
  it('渲染层任意元素的 className 不得同时出现滚动与垂直/水平居中', () => {
    const offenders: string[] = []
    for (const file of listTsx(RENDERER_ROOT)) {
      const source = readFileSync(file, 'utf8')
      for (const value of extractClassNames(source)) {
        const list = tokens(value)
        const scrolls = list.includes('overflow-y-auto') || list.includes('overflow-auto')
        const centers = list.includes('items-center') || list.includes('justify-center')
        if (scrolls && centers) {
          const rel = file.slice(ROOT.length + 1).replace(/\\/g, '/')
          offenders.push(`${rel}: ${value.trim()}`)
        }
      }
    }
    // flex 居中 + overflow 会把超出视口的顶部内容推到不可滚动区域，必须拆成外层滚动 + 内层 min-h-full 居中
    expect(offenders).toEqual([])
  })

  it('WelcomeQuickLaunch 使用安全滚动居中与容器查询 5 列网格', () => {
    const source = readFileSync(join(ROOT, WELCOME_REL), 'utf8')

    // 外层滚动容器复用全站 scroll-thin，内层 min-h-full 安全居中
    expect(source).toContain('className="scroll-thin h-full overflow-x-hidden overflow-y-auto"')
    expect(source).toContain(
      'className="@container flex min-h-full w-full items-center justify-center px-6 py-8"'
    )
    expect(source).toContain('className="w-full min-w-0 max-w-[720px]"')
    expect(source).not.toContain('items-center justify-center overflow-y-auto')
    expect(source).not.toContain('max-w-[660px]')

    const scrollIdx = source.indexOf('scroll-thin h-full overflow-x-hidden overflow-y-auto')
    const centerIdx = source.indexOf('@container flex min-h-full')
    const gridIdx = source.indexOf('@[600px]:grid-cols-5')
    expect(scrollIdx).toBeGreaterThan(-1)
    expect(centerIdx).toBeGreaterThan(scrollIdx)
    expect(gridIdx).toBeGreaterThan(centerIdx)

    // 容器查询 2 / 3 / 5 列，不再用视口 sm:grid-cols-4 导致第 5 卡孤立换行
    expect(source).toContain(
      'className="mt-6 grid grid-cols-2 gap-2.5 @[380px]:grid-cols-3 @[600px]:grid-cols-5"'
    )
    expect(source).not.toContain('sm:grid-cols-4')
  })

  it('5 张入口卡满足 <button> 纵向 flex 子项 w-full min-w-0 约束', () => {
    const source = readFileSync(join(ROOT, WELCOME_REL), 'utf8')
    const count = (needle: string): number => source.split(needle).length - 1

    expect(count("className=\"glass-bento-card")).toBe(5)
    expect(count('flex min-w-0 flex-col items-start')).toBe(5)
    expect(count('mt-2.5 w-full min-w-0 truncate text-xs font-semibold text-ink')).toBe(5)
    expect(count('mt-0.5 w-full min-w-0 line-clamp-1 text-2xs text-ink-3')).toBe(5)
  })
})
