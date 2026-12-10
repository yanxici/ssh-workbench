import { afterEach, describe, expect, it } from 'vitest'
import { cachedHome, forgetHome, rememberHome } from '@/lib/remoteHome'

// 缓存是模块级单例，用例之间必须清干净，否则顺序一变就会串味
const USED = ['s1', 's2', 's3', '', ' ', '__proto__', 'constructor', 'a/b', '会话-1']
afterEach(() => {
  for (const id of USED) forgetHome(id)
})

describe('cachedHome', () => {
  it('未记录的会话返回空串而不是 undefined', () => {
    expect(cachedHome('s1')).toBe('')
  })

  it('命中后返回记录的路径', () => {
    rememberHome('s1', '/home/alice')
    expect(cachedHome('s1')).toBe('/home/alice')
  })

  it('空 sessionId 查不到东西', () => {
    expect(cachedHome('')).toBe('')
  })

  it.each(['__proto__', 'constructor'])('原型链上的属性名 %s 不会被当成命中', (id) => {
    expect(cachedHome(id)).toBe('')
  })
})

describe('rememberHome', () => {
  it('同一会话重复写入以最后一次为准', () => {
    rememberHome('s1', '/home/alice')
    rememberHome('s1', '/root')
    expect(cachedHome('s1')).toBe('/root')
  })

  // 空串代表主进程没拿到 home；写进去会让后续调用误以为已命中而不再发 IPC
  it('空 home 不写入', () => {
    rememberHome('s1', '')
    expect(cachedHome('s1')).toBe('')
  })

  it('空 home 不会覆盖已有记录', () => {
    rememberHome('s1', '/home/alice')
    rememberHome('s1', '')
    expect(cachedHome('s1')).toBe('/home/alice')
  })

  it('不同会话互相隔离', () => {
    rememberHome('s1', '/home/alice')
    rememberHome('s2', '/home/bob')
    expect(cachedHome('s1')).toBe('/home/alice')
    expect(cachedHome('s2')).toBe('/home/bob')
    expect(cachedHome('s3')).toBe('')
  })

  it('路径原样保存，不做裁剪或规范化', () => {
    rememberHome('s1', '/home/with space/')
    expect(cachedHome('s1')).toBe('/home/with space/')
    rememberHome('s2', '/')
    expect(cachedHome('s2')).toBe('/')
    rememberHome('s3', 'C:\\Users\\alice')
    expect(cachedHome('s3')).toBe('C:\\Users\\alice')
  })

  it('空白字符串是非空 home，会被写入', () => {
    rememberHome('s1', ' ')
    expect(cachedHome('s1')).toBe(' ')
  })

  it.each(['', ' ', 'a/b', '会话-1', '__proto__', 'constructor'])(
    '特殊 sessionId %j 可以正常存取',
    (id) => {
      rememberHome(id, '/home/x')
      expect(cachedHome(id)).toBe('/home/x')
    }
  )

  it('sessionId 区分大小写', () => {
    rememberHome('s1', '/home/alice')
    expect(cachedHome('S1')).toBe('')
  })
})

describe('forgetHome', () => {
  it('清除后读回空串', () => {
    rememberHome('s1', '/home/alice')
    forgetHome('s1')
    expect(cachedHome('s1')).toBe('')
  })

  it('只清除指定会话', () => {
    rememberHome('s1', '/home/alice')
    rememberHome('s2', '/home/bob')
    forgetHome('s1')
    expect(cachedHome('s1')).toBe('')
    expect(cachedHome('s2')).toBe('/home/bob')
  })

  it('清除不存在的会话不抛错', () => {
    expect(() => forgetHome('s1')).not.toThrow()
    expect(() => forgetHome('')).not.toThrow()
  })

  it('重复清除是幂等的', () => {
    rememberHome('s1', '/home/alice')
    forgetHome('s1')
    forgetHome('s1')
    expect(cachedHome('s1')).toBe('')
  })

  it('清除后可以重新记录（断开重连后同 id 复用）', () => {
    rememberHome('s1', '/home/alice')
    forgetHome('s1')
    rememberHome('s1', '/home/alice2')
    expect(cachedHome('s1')).toBe('/home/alice2')
  })
})
