import type { Client, ClientChannel } from 'ssh2'
import { describe, expect, it } from 'vitest'
import { createCancelToken, execCollect } from '../../src/main/ssh/exec'

describe('cancelToken & execCollect', () => {
  it('基础语义与广播：一次 cancel 命中所有订阅者且置位 cancelled', () => {
    const token = createCancelToken()
    expect(token.cancelled).toBe(false)
    expect(typeof token.onCancel).toBe('function')
    expect(typeof token.cancel).toBe('function')

    let hits = 0
    const unsubs: Array<() => void> = []
    for (let idx = 0; idx < 10; idx += 1) {
      const off = token.onCancel?.(() => {
        hits += 1
      })
      if (off) unsubs.push(off)
    }
    expect(unsubs).toHaveLength(10)

    token.cancel()
    expect(hits).toBe(10)
    expect(token.cancelled).toBe(true)
  })

  it('幂等与退订：重复 cancel 只广播一次，退订后不再收到广播', () => {
    let hits = 0
    const token = createCancelToken()
    token.onCancel?.(() => {
      hits += 1
    })
    token.cancel()
    token.cancel()
    token.cancel()
    expect(hits).toBe(1)

    const unsubToken = createCancelToken()
    let called = 0
    const off = unsubToken.onCancel?.(() => {
      called += 1
    })
    off?.()
    unsubToken.cancel()
    expect(called).toBe(0)
  })

  it('单个订阅者抛错不冒出且不影响其他订阅者', () => {
    const token = createCancelToken()
    let okCount = 0
    token.onCancel?.(() => {
      throw new Error('订阅者故意抛错')
    })
    token.onCancel?.(() => {
      okCount += 1
    })

    expect(() => token.cancel()).not.toThrow()
    expect(okCount).toBe(1)
  })

  it('execCollect 遇到已取消令牌直接结算且不开通道', async () => {
    const fakeClient = {
      exec(): never {
        throw new Error('不该走到这里：已取消的令牌必须先结算')
      }
    } as unknown as Client

    const preCancelled = createCancelToken()
    preCancelled.cancel()
    const outcome = await execCollect(fakeClient, 'true', 5000, preCancelled)
    expect(outcome.status).toBe('cancelled')
  })

  it('execCollect 运行中被取消时返回 cancelled 并关闭通道', async () => {
    const token = createCancelToken()
    let closed = false
    const fakeStream = {
      on(): void {
        /* noop */
      },
      close(): void {
        closed = true
      },
      stderr: {
        on(): void {
          /* noop */
        }
      }
    } as unknown as ClientChannel

    const fakeClient = {
      exec(_cmd: string, cb: (err: Error | undefined, stream: ClientChannel) => void): void {
        cb(undefined, fakeStream)
      }
    } as unknown as Client

    const pending = execCollect(fakeClient, 'sleep 100', 60_000, token)
    await new Promise((resolve) => setTimeout(resolve, 30))
    token.cancel()
    const outcome = await pending

    expect(outcome.status).toBe('cancelled')
    expect(closed).toBe(true)
  })
})
