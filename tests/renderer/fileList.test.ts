import { describe, it, expect } from 'vitest'
import type { RemoteFile } from '@shared/types'
import { compareDirFirst, fileFilterNeedle, filterByName, nextSelection } from '@/lib/fileList'
import { expandChain, isUnsafeForTerminal, shellQuote } from '@/lib/remotePath'

function rf(name: string, type: RemoteFile['type'] = 'file'): RemoteFile {
  return {
    name,
    path: `/x/${name}`,
    type,
    size: 0,
    mode: 0,
    modeStr: '',
    uid: 0,
    gid: 0,
    mtime: 0,
    isLink: type === 'symlink'
  }
}

describe('fileList.filterByName', () => {
  const files = [rf('Alpha.log'), rf('beta.txt'), rf('ALPHABET', 'directory')]

  it('returns the same array reference when the needle is blank', () => {
    expect(filterByName(files, '', (f) => f.name)).toBe(files)
    // whitespace-only must not filter everything out
    expect(filterByName(files, '   ', (f) => f.name)).toBe(files)
  })

  it('matches case-insensitively on trimmed substrings', () => {
    expect(filterByName(files, '  alpha ', (f) => f.name).map((f) => f.name)).toEqual([
      'Alpha.log',
      'ALPHABET'
    ])
    expect(filterByName(files, 'zzz', (f) => f.name)).toEqual([])
  })

  it('works on wrapped rows via nameOf', () => {
    const rows = files.map((file) => ({ file, depth: 0 }))
    expect(filterByName(rows, 'BETA', (r) => r.file.name)).toEqual([rows[1]])
  })

  it('normalizes the needle', () => {
    expect(fileFilterNeedle('  MiXeD ')).toBe('mixed')
  })
})

describe('fileList.compareDirFirst', () => {
  it('puts directories first, then sorts by name', () => {
    const sorted = [rf('b.txt'), rf('zeta', 'directory'), rf('a.txt'), rf('alpha', 'directory')]
      .sort(compareDirFirst)
      .map((f) => f.name)
    expect(sorted).toEqual(['alpha', 'zeta', 'a.txt', 'b.txt'])
  })

  it('orders files and symlinks by name together (comparator stays consistent)', () => {
    const sorted = [rf('c'), rf('b', 'symlink'), rf('a')].sort(compareDirFirst).map((f) => f.name)
    expect(sorted).toEqual(['a', 'b', 'c'])
    expect(compareDirFirst(rf('a'), rf('b', 'symlink'))).toBeLessThan(0)
    expect(compareDirFirst(rf('b', 'symlink'), rf('a'))).toBeGreaterThan(0)
  })
})

describe('fileList.nextSelection', () => {
  it('single-selects without modifier', () => {
    expect(nextSelection(['/a', '/b'], '/c', false)).toEqual(['/c'])
  })

  it('toggles with modifier', () => {
    expect(nextSelection(['/a'], '/b', true)).toEqual(['/a', '/b'])
    expect(nextSelection(['/a', '/b'], '/a', true)).toEqual(['/b'])
  })
})

describe('remotePath', () => {
  it('expandChain lists ancestors and collapses extra slashes', () => {
    expect(expandChain('/home/share')).toEqual(['/home', '/home/share'])
    expect(expandChain('/')).toEqual([])
    expect(expandChain('//home//share/')).toEqual(['/home', '/home/share'])
  })

  it('shellQuote wraps and escapes single quotes', () => {
    expect(shellQuote('/tmp/a b')).toBe("'/tmp/a b'")
    expect(shellQuote("it's")).toBe("'it'\\''s'")
  })

  it('isUnsafeForTerminal flags control characters only', () => {
    expect(isUnsafeForTerminal('/tmp/a\rb')).toBe(true)
    expect(isUnsafeForTerminal('/tmp/\x1b[200~')).toBe(true)
    expect(isUnsafeForTerminal('/tmp/plain dir')).toBe(false)
  })
})
