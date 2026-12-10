import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

interface DiffFileStat {
  path: string
  insertions: number
  deletions: number
}

interface DiffBudgetResult {
  ok: boolean
  warned: boolean
  exitCode: number
  filesChanged: number
  insertions: number
  deletions: number
  ignoredCount: number
  violations: string[]
}

interface DiffBudgetModule {
  isSourceFile: (filePath: string) => boolean
  parseNumstat: (raw: string) => DiffFileStat[]
  evaluateDiffBudget: (
    input: { files: DiffFileStat[] },
    options?: { warnOnly?: boolean; refactor?: boolean }
  ) => DiffBudgetResult
}

const require = createRequire(import.meta.url)
const { isSourceFile, parseNumstat, evaluateDiffBudget } =
  require('../../scripts/check-diff-budget.cjs') as DiffBudgetModule

describe('check-diff-budget tool', () => {
  it('小改动在预算内通过（含纯删除重构不罚分）', () => {
    const res = evaluateDiffBudget({
      files: [
        { path: 'src/main/ipc/sftp.ts', insertions: 80, deletions: 420 },
        { path: 'src/renderer/src/App.tsx', insertions: 40, deletions: 180 },
        { path: 'native/crates/portix-core/src/lib.rs', insertions: 30, deletions: 50 }
      ]
    })
    expect(res.ok).toBe(true)
    expect(res.exitCode).toBe(0)
    expect(res.filesChanged).toBe(3)
    expect(res.insertions).toBe(150)
    expect(res.deletions).toBe(650)
    expect(res.violations).toHaveLength(0)
  })

  it('超过 500 新增源码行拦截', () => {
    const res = evaluateDiffBudget({
      files: [
        { path: 'src/main/session.ts', insertions: 301, deletions: 10 },
        { path: 'src/renderer/src/Terminal.tsx', insertions: 200, deletions: 5 }
      ]
    })
    expect(res.ok).toBe(false)
    expect(res.exitCode).toBe(1)
    expect(res.warned).toBe(false)
    expect(res.insertions).toBe(501)
    expect(res.violations).toHaveLength(1)
  })

  it('超过 10 个源码文件拦截', () => {
    const files = Array.from({ length: 11 }, (_, idx) => ({
      path: `src/shared/mod-${idx}.ts`,
      insertions: 10,
      deletions: 0
    }))
    const res = evaluateDiffBudget({ files })
    expect(res.ok).toBe(false)
    expect(res.exitCode).toBe(1)
    expect(res.filesChanged).toBe(11)
    expect(res.violations).toHaveLength(1)
  })

  it('忽略非源码文件（docs/scripts/lockfile/.d.ts/构建产物）', () => {
    const files = [
      { path: 'docs/agents/gates-and-review.md', insertions: 900, deletions: 0 },
      { path: 'scripts/verify-file-size.cjs', insertions: 600, deletions: 0 },
      { path: 'package-lock.json', insertions: 5000, deletions: 1200 },
      { path: 'src/shared/env.d.ts', insertions: 800, deletions: 0 },
      { path: 'out/main/index.js', insertions: 2000, deletions: 0 },
      { path: 'src/shared/ipc.ts', insertions: 20, deletions: 5 }
    ]
    const res = evaluateDiffBudget({ files })
    expect(res.ok).toBe(true)
    expect(res.exitCode).toBe(0)
    expect(res.filesChanged).toBe(1)
    expect(res.insertions).toBe(20)
    expect(res.ignoredCount).toBe(5)
    expect(isSourceFile('src/shared/env.d.ts')).toBe(false)
    expect(isSourceFile('native/crates/portix-core/src/zmodem.rs')).toBe(true)
  })

  it('--warn-only 超标时输出告警但返回 0', () => {
    const res = evaluateDiffBudget(
      {
        files: [{ path: 'src/main/big.ts', insertions: 650, deletions: 0 }]
      },
      { warnOnly: true }
    )
    expect(res.ok).toBe(false)
    expect(res.warned).toBe(true)
    expect(res.exitCode).toBe(0)
    expect(res.violations).toHaveLength(1)
  })

  it('parseNumstat 正确解析普通路径与重命名路径', () => {
    const raw = [
      '12\t3\tsrc/shared/ipc.ts',
      '5\t0\tsrc/main/{old => new}/helper.ts',
      '-\t-\tresources/icon.png'
    ].join('\n')
    const parsed = parseNumstat(raw)
    expect(parsed).toHaveLength(3)
    expect(parsed[0]).toEqual({ path: 'src/shared/ipc.ts', insertions: 12, deletions: 3 })
    expect(parsed[1]).toEqual({ path: 'src/main/new/helper.ts', insertions: 5, deletions: 0 })
    expect(parsed[2]).toEqual({ path: 'resources/icon.png', insertions: 0, deletions: 0 })
  })
})
