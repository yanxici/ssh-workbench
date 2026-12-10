import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import type { IpcResult } from '@shared/types'
import {
  useCwdStore,
  seedCwdFromHome,
  applyOsc7,
  applyOscTitle,
  feedTerminalInput,
  forgetCwd,
  resetSessionCwd
} from '@/stores/cwdStore'

/*
 * 只替换 uploadDir：它在真实实现里会拉起 ipc → toast 链路，而 store 只用到
 * normalizeRemoteDir。这里的替身额外折叠 `..`（真实实现只折叠斜杠），
 * S7 对 `..` 的断言依赖这一点，和旧 verify-cwdstore.cjs 的 STUBS 保持一致。
 */
vi.mock('@/lib/uploadDir', () => ({
  normalizeRemoteDir: (p: unknown): string => {
    if (typeof p !== 'string' || !p) return ''
    const out: string[] = []
    for (const seg of p.split('/')) {
      if (!seg || seg === '.') continue
      if (seg === '..') {
        out.pop()
        continue
      }
      out.push(seg)
    }
    return '/' + out.join('/')
  }
}))

const SESSION_IDS = ['s1', 's2', 's3', 's4', 's5', 's6']

interface HomeRequest {
  id: string
  resolve: (res: IpcResult<string>) => void
}

let homeRequests: HomeRequest[] = []

const st = (): ReturnType<typeof useCwdStore.getState> => useCwdStore.getState()
const seqOf = (id: string): number => st().seq[id] ?? 0
const pathOf = (id: string): string => st().path[id] ?? ''
/** 让 store 里 void 出去的异步链（含 sftp.home 回调）跑完 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  homeRequests = []
  // window 只在缺 home 缓存、需要异步补查时才会被摸到
  vi.stubGlobal('window', {
    api: {
      sftp: {
        home: (id: string): Promise<IpcResult<string>> =>
          new Promise((resolve) => {
            homeRequests.push({ id, resolve })
          })
      }
    }
  })
})

afterEach(() => {
  for (const id of SESSION_IDS) forgetCwd(id)
  vi.unstubAllGlobals()
})

describe('cwdStore', () => {
  describe('seed：只落基准，不产生事件', () => {
    it('S1-S2 seed 落基准且不递增 seq（不该触发跟随）', () => {
      seedCwdFromHome('s1', '/home/dev')
      expect(pathOf('s1')).toBe('/home/dev')
      expect(seqOf('s1')).toBe(0)
    })

    it('S3 seed 不覆盖已有值', () => {
      seedCwdFromHome('s1', '/home/dev')
      seedCwdFromHome('s1', '/srv')
      expect(pathOf('s1')).toBe('/home/dev')
    })
  })

  describe('setPath：每次都产生事件', () => {
    it('S4-S6 更新路径并递增 seq，同一路径再 cd 也递增', () => {
      st().setPath('s1', '/opt')
      expect(pathOf('s1')).toBe('/opt')
      expect(seqOf('s1')).toBe(1)
      st().setPath('s1', '/opt')
      expect(seqOf('s1')).toBe(2)
    })

    it('S7 路径归一化（尾斜杠 / 重复斜杠 / ..）', () => {
      st().setPath('s1', '/var//log/../log/')
      expect(pathOf('s1')).toBe('/var/log')
    })

    it('S8-S9 空路径与 null 不产生事件', () => {
      st().setPath('s1', '/opt')
      st().setPath('s1', '')
      expect(seqOf('s1')).toBe(1)
      st().setPath('s1', null as unknown as string)
      expect(seqOf('s1')).toBe(1)
    })

    it('S10-S11 会话之间互不干扰', () => {
      st().setPath('s1', '/var/log')
      st().setPath('s2', '/tmp')
      expect(pathOf('s1')).toBe('/var/log')
      expect(seqOf('s2')).toBe(1)
    })
  })

  describe('OSC 7 覆盖', () => {
    it('S12-S13 OSC7 覆盖本地解析并算一次事件', () => {
      st().setPath('s1', '/var/log')
      applyOsc7('s1', 'file://host/home/dev/work')
      expect(pathOf('s1')).toBe('/home/dev/work')
      expect(seqOf('s1')).toBe(2)
    })

    it('S14 非法 OSC7 不产生事件', () => {
      st().setPath('s1', '/var/log')
      applyOsc7('s1', 'not-a-url')
      expect(seqOf('s1')).toBe(1)
    })
  })

  describe('forget', () => {
    it('S15-S17 清掉路径与 seq，且不影响其它会话', () => {
      st().setPath('s1', '/var/log')
      st().setPath('s2', '/tmp')
      st().forget('s1')
      expect(pathOf('s1')).toBe('')
      expect(seqOf('s1')).toBe(0)
      expect(pathOf('s2')).toBe('/tmp')
    })
  })

  describe('订阅方按 seq 判断（模拟 FileExplorer 的跟随循环）', () => {
    it('S18-S19 每次 cd 都触发一次跟随（含重复路径），退订后不再跟随', () => {
      let followed = 0
      const jumps: string[] = []
      const unsub = useCwdStore.subscribe((s) => {
        const seq = s.seq.s3 ?? 0
        if (seq <= followed) return
        followed = seq
        jumps.push(s.path.s3)
      })
      st().setPath('s3', '/a')
      st().setPath('s3', '/a') // 用户手动逛走后再 cd 回同一路径 —— 必须再跳一次
      st().setPath('s3', '/b')
      unsub()
      st().setPath('s3', '/c')
      expect(jumps).toEqual(['/a', '/a', '/b'])
      expect(followed).toBe(3)
    })
  })

  describe('Tab 补全 + 方向键历史：经由 xterm 缓冲区行兜底', () => {
    it('S20-S21 Tab 补全 cd dataEMB/ 仍能更新 cwd 并递增 seq', async () => {
      seedCwdFromHome('s4', '/home/yjy')
      feedTerminalInput('s4', 'cd data\t')
      feedTerminalInput('s4', '\r', 'yjy@yjy:~$ cd dataEMB/')
      await flush()
      expect(pathOf('s4')).toBe('/home/yjy/dataEMB')
      expect(seqOf('s4')).toBe(1)
    })

    it('S22-S23 方向键历史 cd log/ 基于当前目录解析并递增 seq', async () => {
      seedCwdFromHome('s4', '/home/yjy')
      feedTerminalInput('s4', 'cd data\t')
      feedTerminalInput('s4', '\r', 'yjy@yjy:~$ cd dataEMB/')
      await flush()
      feedTerminalInput('s4', '\x1b[A')
      feedTerminalInput('s4', '\r', 'yjy@yjy:~/dataEMB$ cd log/')
      await flush()
      expect(pathOf('s4')).toBe('/home/yjy/dataEMB/log')
      expect(seqOf('s4')).toBe(2)
    })
  })

  describe('OSC 0/2 标题与被动上报去重', () => {
    it('S24 导出 applyOscTitle', () => {
      expect(typeof applyOscTitle).toBe('function')
    })

    it('S25 同目录重复 OSC 0 标题不递增 seq（执行 ls 不拽走侧栏）', async () => {
      st().setPath('s4', '/home/yjy/dataEMB/log')
      const seqBefore = seqOf('s4')
      applyOscTitle('s4', 'yjy@yjy: /home/yjy/dataEMB/log')
      await flush()
      expect(seqOf('s4')).toBe(seqBefore)
    })

    it('S26-S27 OSC 0 标题变化时更新路径并递增 seq', async () => {
      st().setPath('s4', '/home/yjy/dataEMB/log')
      const seqBefore = seqOf('s4')
      applyOscTitle('s4', 'yjy@yjy: /var/log')
      await flush()
      expect(pathOf('s4')).toBe('/var/log')
      expect(seqOf('s4')).toBe(seqBefore + 1)
    })

    it('S28 同目录重复 OSC 7 不递增 seq', () => {
      st().setPath('s4', '/var/log')
      const seqBefore = seqOf('s4')
      applyOsc7('s4', 'file://host/var/log')
      expect(seqOf('s4')).toBe(seqBefore)
    })

    it('S29-S30 缺 home 时发起 sftp.home 查询，乱序回调不会用旧标题覆盖新目录', async () => {
      applyOscTitle('s5', 'yjy@yjy: ~')
      applyOscTitle('s5', 'yjy@yjy: ~/dataEMB')
      expect(homeRequests.length).toBe(2)
      // 故意让后发的先回来、先发的后回来，验证代际守卫
      homeRequests[1].resolve({ ok: true, data: '/home/yjy' })
      await flush()
      homeRequests[0].resolve({ ok: true, data: '/home/yjy' })
      await flush()
      expect(pathOf('s5')).toBe('/home/yjy/dataEMB')
    })
  })

  describe('重连复用同一 sessionId', () => {
    it('S31 导出 resetSessionCwd', () => {
      expect(typeof resetSessionCwd).toBe('function')
    })

    it('S32-S33 清旧目录但保留单调 seq', () => {
      st().setPath('s6', '/opt/old')
      st().setPath('s6', '/opt/older')
      const seqBeforeReset = seqOf('s6')
      resetSessionCwd('s6')
      expect(pathOf('s6')).toBe('')
      expect(seqOf('s6')).toBe(seqBeforeReset)
    })

    it('S34-S35 重连后相对 cd 基于新 home 解析，首次 cd 的 seq 仍大于旧游标', async () => {
      st().setPath('s6', '/opt/old')
      st().setPath('s6', '/opt/older')
      const seqBeforeReset = seqOf('s6')
      resetSessionCwd('s6')
      seedCwdFromHome('s6', '/home/yjy')
      feedTerminalInput('s6', 'cd work\r')
      await flush()
      expect(pathOf('s6')).toBe('/home/yjy/work')
      expect(seqOf('s6')).toBe(seqBeforeReset + 1)
    })
  })
})
