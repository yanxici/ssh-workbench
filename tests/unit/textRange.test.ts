import iconv from 'iconv-lite'
import { afterAll, describe, expect, it } from 'vitest'
import { resetNativeForTests } from '../../src/main/native/index'
import { gbPendingBytes, nextGbState } from '../../src/main/ssh/textRange'

const prevNativeEnv = process.env.PORTIX_NATIVE

function useNative(enabled: boolean): void {
  process.env.PORTIX_NATIVE = enabled ? '1' : '0'
  resetNativeForTests()
}

async function pendingFor(
  file: Buffer,
  start: number,
  base: number,
  enabled: boolean
): Promise<number> {
  useNative(enabled)
  const slice = file.subarray(base)
  return gbPendingBytes(slice, start - base, base, async (offset, length) =>
    file.subarray(offset, offset + length)
  )
}

afterAll(() => {
  if (prevNativeEnv === undefined) {
    delete process.env.PORTIX_NATIVE
  } else {
    process.env.PORTIX_NATIVE = prevNativeEnv
  }
  resetNativeForTests()
})

describe('textRange (GB18030 页首反向对齐)', () => {
  const twoByte = iconv.encode('中文页首对齐', 'gb18030')
  const fourByte = iconv.encode('𠀀页首对齐', 'gb18030')
  const ascii = Buffer.from('ASCII mixed 123\n', 'latin1')
  const invalid = Buffer.from([0x41, 0x81, 0x30, 0xff, 0x42, 0x81, 0x30])

  const cases: Array<[string, Buffer, number, number]> = [
    ['2-byte Chinese at file start', twoByte, 0, 0],
    ['2-byte Chinese page starts at byte 1', twoByte, 1, 0],
    ['2-byte Chinese page starts at byte 2', twoByte, 2, 0],
    ['4-byte Chinese page starts at byte 3', fourByte, 3, 0],
    ['ASCII mixed', ascii, 5, 0],
    ['file end', twoByte, twoByte.length, 0],
    ['invalid bytes', invalid, 3, 0],
    ['multi-block backward scan', Buffer.from([0x81, 0x40]), 1, 1]
  ]

  for (const [name, file, start, base] of cases) {
    it(`${name}: JS 与 Rust 输出一致`, async () => {
      const nativeRes = await pendingFor(file, start, base, true)
      const jsRes = await pendingFor(file, start, base, false)
      expect(nativeRes).toBe(jsRes)
    })
  }

  it('nextGbState 状态机边界', () => {
    expect(nextGbState(0, 0x41)).toBe(0)
    expect(nextGbState(1, 0x30)).toBe(2)
    expect(nextGbState(0, 0xff)).toBe(-1)
  })
})
