import { describe, it, expect } from 'vitest'
import { decideFollow, decideInitial } from '@/lib/cwdFollow'

describe('cwdFollow', () => {
  describe('decideInitial：首次挂载落在哪', () => {
    it('I1 有已知 cwd + 开着跟随 → 直接进目录树', () => {
      expect(decideInitial({ knownCwd: '/var/log', follow: true, tab: 'workspace' })).toEqual({
        dir: '/var/log',
        tab: 'fs'
      })
    })

    it('I2 关掉跟随时不替用户切 Tab', () => {
      expect(decideInitial({ knownCwd: '/var/log', follow: false, tab: 'workspace' })).toEqual({
        dir: '/var/log',
        tab: 'workspace'
      })
    })

    it('I3 没有已知 cwd → 留在工作区，等 home 解析', () => {
      expect(decideInitial({ knownCwd: '', follow: true, tab: 'workspace' })).toEqual({
        dir: '',
        tab: 'workspace'
      })
    })

    it('I4 已知 cwd 归一化（折叠斜杠、去尾斜杠）', () => {
      expect(decideInitial({ knownCwd: '  /srv/app//', follow: true, tab: 'workspace' })).toEqual({
        dir: '/srv/app',
        tab: 'fs'
      })
    })

    it('I5 根目录也算有效 cwd', () => {
      expect(decideInitial({ knownCwd: '/', follow: true, tab: 'workspace' })).toEqual({
        dir: '/',
        tab: 'fs'
      })
    })
  })

  describe('decideFollow：一次次 cd', () => {
    const base = { connected: true, follow: true, currentDir: '/home/dev' }

    it('F1 新事件 → 跳过去', () => {
      expect(decideFollow({ ...base, seq: 1, followedSeq: 0, path: '/var/log' })).toEqual({
        jump: '/var/log',
        followedSeq: 1
      })
    })

    it('F2 同一事件不重复消费', () => {
      expect(decideFollow({ ...base, seq: 1, followedSeq: 1, path: '/var/log' })).toEqual({
        jump: null,
        followedSeq: 1
      })
    })

    it('F3 已经在目标目录 → 游标前进但不做无意义的 UI 清空', () => {
      expect(
        decideFollow({ ...base, currentDir: '/var/log', seq: 2, followedSeq: 1, path: '/var/log' })
      ).toEqual({ jump: null, followedSeq: 2 })
    })

    it('F4 用户手动逛到 /etc 后再 cd 回 /var/log → 必须跳回去', () => {
      expect(
        decideFollow({ ...base, currentDir: '/etc', seq: 3, followedSeq: 2, path: '/var/log' })
      ).toEqual({ jump: '/var/log', followedSeq: 3 })
    })

    it('F5 序号前进但路径还没解析出来 → 游标不前进', () => {
      expect(decideFollow({ ...base, seq: 4, followedSeq: 3, path: '' })).toEqual({
        jump: null,
        followedSeq: 3
      })
    })

    it('F6 关掉跟随 → 不跳，但游标跟上', () => {
      expect(decideFollow({ ...base, follow: false, seq: 5, followedSeq: 4, path: '/opt' })).toEqual({
        jump: null,
        followedSeq: 5
      })
    })

    it('F7 断线时同样只推进游标', () => {
      expect(
        decideFollow({ ...base, connected: false, seq: 6, followedSeq: 5, path: '/opt' })
      ).toEqual({ jump: null, followedSeq: 6 })
    })

    it('F8 序号回退（切会话残留）→ 不跳也不回退游标', () => {
      expect(decideFollow({ ...base, seq: 3, followedSeq: 5, path: '/opt' })).toEqual({
        jump: null,
        followedSeq: 5
      })
    })

    it('F9 路径比较前先归一化（/var//log/ 与 /var/log 是同一处）', () => {
      expect(
        decideFollow({ ...base, currentDir: '/var//log/', seq: 7, followedSeq: 6, path: '/var/log' })
      ).toEqual({ jump: null, followedSeq: 7 })
    })

    it('F10 带空格的目录名原样返回', () => {
      expect(decideFollow({ ...base, seq: 8, followedSeq: 7, path: '/opt/my dir' })).toEqual({
        jump: '/opt/my dir',
        followedSeq: 8
      })
    })

    it('F11 纯空白路径视为无路径', () => {
      expect(decideFollow({ ...base, seq: 9, followedSeq: 8, path: '   ' })).toEqual({
        jump: null,
        followedSeq: 8
      })
    })
  })

  describe('真实序列：cd → 打开面板 → 手动逛 → 再 cd', () => {
    // 面板还没挂载时用户就 cd 了两次，之后的三条断言共享这段前置状态
    function replayBeforeMount(): { currentDir: string; followed: number } {
      let followed = 0
      let currentDir = ''
      const events = [
        { seq: 1, path: '/var/log' },
        { seq: 2, path: '/etc/nginx' }
      ]
      for (const e of events) {
        const d = decideFollow({
          connected: true,
          follow: true,
          currentDir,
          followedSeq: followed,
          ...e
        })
        followed = d.followedSeq
        if (d.jump) currentDir = d.jump
      }
      return { currentDir, followed }
    }

    it('S1 连续 cd 后最终停在最后那个目录', () => {
      expect(replayBeforeMount()).toEqual({ currentDir: '/etc/nginx', followed: 2 })
    })

    it('S2 首次打开面板直接落在终端当前目录并显示目录树', () => {
      const { currentDir } = replayBeforeMount()
      expect(decideInitial({ knownCwd: currentDir, follow: true, tab: 'workspace' })).toEqual({
        dir: '/etc/nginx',
        tab: 'fs'
      })
    })

    it('S3 手动逛走后 cd 回同一路径仍会跳', () => {
      const { followed } = replayBeforeMount()
      const d2 = decideFollow({
        connected: true,
        follow: true,
        currentDir: '/tmp',
        followedSeq: followed,
        seq: 3,
        path: '/etc/nginx'
      })
      expect(d2).toEqual({ jump: '/etc/nginx', followedSeq: 3 })
    })
  })
})
