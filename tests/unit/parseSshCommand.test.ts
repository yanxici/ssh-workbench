import { describe, expect, it } from 'vitest'
import { parseSshCommand } from '../../src/main/util/parseSshCommand'

describe('parseSshCommand', () => {
  const validCases = [
    {
      input: 'ssh root@192.168.1.10',
      expected: { username: 'root', host: '192.168.1.10', port: 22 }
    },
    {
      input: 'ssh root@10.0.0.5 -p 2222',
      expected: { username: 'root', host: '10.0.0.5', port: 2222 }
    },
    {
      input: 'ssh -p 2222 admin@192.168.8.9',
      expected: { username: 'admin', host: '192.168.8.9', port: 2222 }
    },
    {
      input: 'ssh -i ~/.ssh/id_rsa root@172.16.1.3',
      expected: {
        username: 'root',
        host: '172.16.1.3',
        port: 22,
        privateKeyPath: '~/.ssh/id_rsa'
      }
    },
    {
      input: 'ssh -l ubuntu 10.20.30.40',
      expected: { username: 'ubuntu', host: '10.20.30.40', port: 22 }
    },
    {
      input: 'ssh -o StrictHostKeyChecking=no root@192.168.1.1',
      expected: { username: 'root', host: '192.168.1.1', port: 22 }
    },
    {
      input: 'ssh root@192.168.1.10 "ls -la /tmp"',
      expected: { username: 'root', host: '192.168.1.10', port: 22 }
    },
    {
      input: 'ssh -p2222 root@10.1.1.1',
      expected: { username: 'root', host: '10.1.1.1', port: 2222 }
    }
  ]

  for (const { input, expected } of validCases) {
    it(`解析合法命令: ${input}`, () => {
      const actual = parseSshCommand(input)
      expect(actual.ok).toBe(true)
      if (!actual.ok) return
      expect(actual.username).toBe(expected.username)
      expect(actual.host).toBe(expected.host)
      expect(actual.port).toBe(expected.port)
      if (expected.privateKeyPath !== undefined) {
        expect(actual.privateKeyPath).toBe(expected.privateKeyPath)
      }
    })
  }

  it.each(['ls -la', 'ssh', '', '   '])('拒绝非法或非 ssh 命令: %j', (input) => {
    expect(parseSshCommand(input).ok).toBe(false)
  })
})
