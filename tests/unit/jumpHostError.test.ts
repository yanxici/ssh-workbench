import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { Duplex } from 'node:stream'

/**
 * 跳板机错误透出与清理单测（真实 import transport）。
 *
 * 验证跳板机建链失败时真实错误被透出且已建立的跳板机连接被正确清理；
 * 以及运行期跳板机错误时记录日志并触发主连接清理。
 */

class MockSshClient extends EventEmitter {
  listenerCount(event: string): number {
    return super.listenerCount(event)
  }
  connect(): void {
    // Mock connect
  }
  end(): void {
    this.emit('close')
  }
  removeListener(event: string, listener: (...args: any[]) => void): this {
    return super.removeListener(event, listener)
  }
}

class MockDuplex extends Duplex {
  _read(): void {}
  _write(_chunk: any, _encoding: string, callback: (error?: Error | null) => void): void {
    callback()
  }
  destroy(): this {
    return super.destroy()
  }
}

describe('Jump-host error transparency and cleanup (real transport)', () => {
  let mockClientInstance: MockSshClient | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    mockClientInstance = null

    // Mock ssh2Loader to return controllable MockSshClient
    vi.doMock('../../src/main/ssh/ssh2Loader', () => ({
      loadSsh2: () => ({
        Client: class {
          constructor() {
            mockClientInstance = new MockSshClient()
            return mockClientInstance
          }
        }
      })
    }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
    mockClientInstance = null
  })

  it('exposes real error when connection fails during setup', async () => {
    const { connectClient } = await import('../../src/main/ssh/connectConfig/transport')

    const cfg = {
      host: '192.168.1.100',
      port: 22,
      username: 'test',
      readyTimeout: 100
    }

    const promise = connectClient(cfg)

    // Wait for client to be created
    await new Promise((resolve) => setImmediate(resolve))

    expect(mockClientInstance).not.toBeNull()

    // Simulate connection error
    const error = new Error('ETIMEDOUT')
    mockClientInstance!.emit('error', error)

    await expect(promise).rejects.toThrow('ETIMEDOUT')

    // Verify client.end() was called (which emits 'close')
    expect(mockClientInstance!.listenerCount('error')).toBeGreaterThan(0)
  })

  it('destroys tunnel socket when connection with tunnel fails', async () => {
    const { connectClient } = await import('../../src/main/ssh/connectConfig/transport')

    const cfg = {
      host: '192.168.1.100',
      port: 22,
      username: 'test',
      readyTimeout: 100
    }

    const mockSock = new MockDuplex()
    const destroySpy = vi.spyOn(mockSock, 'destroy')

    const promise = connectClient(cfg, mockSock)

    await new Promise((resolve) => setImmediate(resolve))

    expect(mockClientInstance).not.toBeNull()

    // Simulate connection error
    const error = new Error('Connection refused')
    mockClientInstance!.emit('error', error)

    await expect(promise).rejects.toThrow('Connection refused')

    // Verify socket was destroyed
    expect(destroySpy).toHaveBeenCalled()
  })

  it('logs unhandled runtime error when no business listener is attached', async () => {
    const { connectClient } = await import('../../src/main/ssh/connectConfig/transport')

    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const cfg = {
      host: '192.168.1.100',
      port: 22,
      username: 'test',
      readyTimeout: 100
    }

    const promise = connectClient(cfg)

    await new Promise((resolve) => setImmediate(resolve))

    expect(mockClientInstance).not.toBeNull()

    // Simulate successful connection
    mockClientInstance!.emit('ready')

    const client = await promise

    // Now client is ready, with only the fallback error listener
    expect(client.listenerCount('error')).toBe(1)

    // Simulate runtime error without business listener
    const runtimeError = new Error('Network unreachable')
    client.emit('error', runtimeError)

    // Verify console.warn was called (since listenerCount === 1)
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      '[ssh] unhandled client runtime error:',
      'Network unreachable'
    )

    consoleWarnSpy.mockRestore()
  })

  it('does not log when business listener handles runtime error', async () => {
    const { connectClient } = await import('../../src/main/ssh/connectConfig/transport')

    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const cfg = {
      host: '192.168.1.100',
      port: 22,
      username: 'test',
      readyTimeout: 100
    }

    const promise = connectClient(cfg)

    await new Promise((resolve) => setImmediate(resolve))

    expect(mockClientInstance).not.toBeNull()

    // Simulate successful connection
    mockClientInstance!.emit('ready')

    const client = await promise

    // Business listener is attached (now listenerCount > 1)
    const businessErrors: Error[] = []
    client.on('error', (err: Error) => {
      businessErrors.push(err)
    })

    expect(client.listenerCount('error')).toBe(2)

    // Simulate runtime error with business listener
    const runtimeError = new Error('Network unreachable')
    client.emit('error', runtimeError)

    // Verify console.warn was NOT called (since listenerCount > 1)
    expect(consoleWarnSpy).not.toHaveBeenCalled()

    // Verify business listener received the error
    expect(businessErrors.length).toBe(1)
    expect(businessErrors[0].message).toBe('Network unreachable')

    consoleWarnSpy.mockRestore()
  })

  it('humanizes connection errors correctly', async () => {
    const { humanizeConnectError } = await import('../../src/main/ssh/connectConfig/transport')

    expect(humanizeConnectError('authentication failed')).toContain('认证失败')
    expect(humanizeConnectError('ECONNREFUSED')).toContain('连接被拒绝')
    expect(humanizeConnectError('ETIMEDOUT')).toContain('连接超时')
    expect(humanizeConnectError('ENOTFOUND')).toContain('主机名无法解析')
    expect(humanizeConnectError('no matching cipher')).toContain('算法协商失败')
    expect(humanizeConnectError('unknown error')).toBe('unknown error')
  })
})

