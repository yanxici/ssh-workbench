import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { Client, ClientChannel, PseudoTtyOptions } from 'ssh2'
import { DEFAULT_SSH_PTY_MODES, SshTransport } from '../../src/main/transport/sshTransport'

function makeFakeChannel(): ClientChannel {
  const ch = new EventEmitter() as ClientChannel & {
    stderr: EventEmitter
    setWindow: ReturnType<typeof vi.fn>
    write: ReturnType<typeof vi.fn>
    end: ReturnType<typeof vi.fn>
  }
  ch.stderr = new EventEmitter()
  ch.setWindow = vi.fn()
  ch.write = vi.fn()
  ch.end = vi.fn()
  return ch
}

describe('SshTransport', () => {
  it('open() 显式协商标准 POSIX PTY modes（开启 ECHO/ONLCR/ICRNL/ICANON 等）', async () => {
    let capturedOpts: PseudoTtyOptions | undefined
    const fakeChannel = makeFakeChannel()
    const fakeClient = {
      shell: vi.fn((opts: PseudoTtyOptions, cb: (err: Error | undefined, ch: ClientChannel) => void) => {
        capturedOpts = opts
        cb(undefined, fakeChannel)
      })
    } as unknown as Client

    const transport = new SshTransport(
      { getClient: async () => fakeClient, term: 'xterm-256color' },
      { onData: () => {}, onClose: () => {} }
    )

    await transport.open({ cols: 120, rows: 40 })

    expect(capturedOpts?.term).toBe('xterm-256color')
    expect(capturedOpts?.cols).toBe(120)
    expect(capturedOpts?.rows).toBe(40)
    expect(capturedOpts?.modes).toEqual(DEFAULT_SSH_PTY_MODES)
    expect(capturedOpts?.modes).toMatchObject({
      ECHO: 1,
      ECHOE: 1,
      ECHOK: 1,
      ICANON: 1,
      ICRNL: 1,
      OPOST: 1,
      ONLCR: 1,
      ISIG: 1
    })

    await transport.close()
  })
})
