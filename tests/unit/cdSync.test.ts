import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  expandChain,
  isUnsafeForTerminal,
  shellQuote
} from '@/components/files/sessionFileTree/treeHelpers'
import { afterAll, describe, expect, it } from 'vitest'

const NASTY = [
  "'", '"', '\\', '$', '`', ';', '&', '|', '>', '<', '(', ')', '{', '}', '[', ']', '*', '?', '!', '#',
  '~', '%', '^', '=', ',', ' ', '\t', '\n', '-', '.', '中', '文', '😀', 'é', '$(', '${', "'\\''"
]
const ALNUM = 'abcXYZ019_'
const RANDOM_CASE_COUNT = 3000

function rnd(limit: number): number {
  return Math.floor(Math.random() * limit)
}

function randomSegment(): string {
  const len = 1 + rnd(12)
  let seg = ''
  for (let i = 0; i < len; i += 1) {
    seg += Math.random() < 0.5 ? NASTY[rnd(NASTY.length)] : ALNUM[rnd(ALNUM.length)]
  }
  return seg.replace(/\//g, '_')
}

function randomPath(): string {
  const depth = 1 + rnd(5)
  let result = ''
  for (let i = 0; i < depth; i += 1) result += `/${randomSegment()}`
  return result
}

const FIXED_CASES = [
  '/',
  '/home/share',
  "/tmp/it's here",
  "/tmp/''''",
  "/tmp/a'; touch CANARY; echo '",
  '/tmp/$(touch CANARY)',
  '/tmp/`touch CANARY`',
  '/tmp/${IFS}touch${IFS}CANARY',
  '/tmp/a && touch CANARY',
  '/tmp/a | touch CANARY',
  '/tmp/\n touch CANARY',
  '/tmp/-rf',
  '/tmp/中文 目录/带 空格',
  `/${'x'.repeat(4000)}`
]

function sanitizeDirPath(workDir: string, rawPath: string): string {
  const segs = rawPath
    .replace(/[:*?"<>|\\]/g, '_')
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      if (seg === '.' || seg === '..') return '_'
      // Win32 会静默剥离目录名末尾的点和空格，并拦截保留设备名，导致创建后路径名不符或失败
      const cleaned = seg.replace(/[. ]+$/g, '_') || '_'
      return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(cleaned)
        ? `_${cleaned}`
        : cleaned
    })
  return path.posix.join(workDir.replace(/\\/g, '/'), 'dirs', ...segs)
}

describe('cdSync', () => {
  const cases = [...FIXED_CASES, ...Array.from({ length: RANDOM_CASE_COUNT }, randomPath)]
  // os.tmpdir() 在 Windows 上可能是短路径，WSL bash 的 cwd 映射不认它，需先展开成真实长路径
  const work = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'cdsync-')))
  const canary = path.join(work, 'CANARY').replace(/\\/g, '/')
  const shells = ['bash', 'dash'].filter((sh) => spawnSync(sh, ['-c', 'true']).status === 0)

  afterAll(() => {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 })
    } catch {
      // Windows 临时目录释放偶发延迟，不影响测试断言结果
    }
  })

  it(
    'shellQuote 喂给真实 bash/dash 逐字节还原且不触发命令注入',
    () => {
      for (const sh of shells) {
        const script = cases.map((p) => `printf '%s\\0' ${shellQuote(p)}`).join('\n')
        // 从 stdin 执行：WSL bash 不认 C:\... 形式的脚本路径，而 cwd 会映射到 /mnt/...
        const res = spawnSync(sh, [], { cwd: work, input: script, maxBuffer: 1 << 28 })
        expect(res.error).toBeUndefined()
        expect(res.status, `${sh} stderr=${res.stderr.toString().slice(0, 200)}`).toBe(0)

        const out = res.stdout.toString('utf8').split('\0')
        out.pop()
        expect(out).toHaveLength(cases.length)
        expect(out).toEqual(cases)
        expect(existsSync(canary), `${sh} 金丝雀文件被创建，存在命令注入`).toBe(false)
      }
    },
    30000
  )

  it(
    '真实目录下通过 shellQuote 执行 cd 与 pwd -P 全部成功',
    () => {
      const dirCases = cases
        .filter((p) => p.length < 150 && !/[\n\t]/.test(p))
        .map((p) => sanitizeDirPath(work, p))
        .filter((d) => d.length < 220)
        .slice(0, 300)

      const createdDirs: string[] = []
      for (const dir of dirCases) {
        try {
          mkdirSync(dir, { recursive: true })
          createdDirs.push(dir)
        } catch {
          // Windows 下部分字符无法建目录，跳过
        }
      }

      for (const sh of shells) {
        // 使用内建 cd/pwd/echo 并切回 BASE="$PWD"，避免 Windows 下子 shell fork 放大数百倍耗时
        const lines = [
          'BASE="$PWD"',
          ...createdDirs.map((dir) => {
            const rel = path.relative(work, dir).replace(/\\/g, '/')
            return `if cd -- ${shellQuote(rel)}; then pwd -P; cd -- "$BASE" || exit 1; else echo FAIL; fi`
          })
        ]
        const res = spawnSync(sh, [], { cwd: work, input: lines.join('\n'), maxBuffer: 1 << 26 })
        expect(res.error).toBeUndefined()
        const out = res.stdout.toString('utf8').split(/\r?\n/)
        out.pop()
        expect(out.includes('FAIL'), `${sh} stderr=${res.stderr.toString().slice(0, 200)}`).toBe(
          false
        )
        expect(out).toHaveLength(createdDirs.length)
      }
    },
    30000
  )

  it('expandChain 推导各级祖先目录链并归一化多余斜杠', () => {
    const chainCases: Array<[string, string[]]> = [
      ['/home/share', ['/home', '/home/share']],
      ['/', []],
      ['/root', ['/root']],
      ['//home//share/', ['/home', '/home/share']]
    ]
    for (const [input, expected] of chainCases) {
      expect(expandChain(input)).toEqual(expected)
    }
  })

  it('isUnsafeForTerminal 拦截终端控制字符并放行正常路径', () => {
    const ctrlPaths = [
      '/tmp/a\x03b',
      '/tmp/a\rrm -rf ~\r',
      '/tmp/\x15x',
      '/tmp/\x1b[200~',
      '/tmp/\x7f',
      '/tmp/a\nb'
    ]
    for (const p of ctrlPaths) {
      expect(isUnsafeForTerminal(p), JSON.stringify(p)).toBe(true)
    }
    for (const p of ['/home/share', '/tmp/中文 目录', "/tmp/it's"]) {
      expect(isUnsafeForTerminal(p), JSON.stringify(p)).toBe(false)
    }
  })
})
