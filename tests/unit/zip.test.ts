import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createZip, zipEntryName } from '../../src/main/native/index'
import { crc32 } from '../../src/main/util/zip'

interface PythonCmd {
  cmd: string
  args: string[]
}

function findPython(): PythonCmd | null {
  const candidates: PythonCmd[] =
    process.platform === 'win32'
      ? [
          { cmd: 'py', args: ['-3'] },
          { cmd: 'python', args: [] },
          { cmd: 'python3', args: [] }
        ]
      : [
          { cmd: 'python3', args: [] },
          { cmd: 'python', args: [] }
        ]

  if (process.platform === 'win32') {
    const roots = [
      path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        'Programs',
        'Python'
      ),
      'C:\\Python314',
      'C:\\Python313',
      'C:\\Python312',
      'C:\\Python311'
    ]
    for (const root of roots) {
      let dirs: string[] = []
      try {
        dirs = fs.readdirSync(root)
      } catch {
        continue
      }
      for (const dir of dirs) {
        for (const exe of ['python.exe', 'pythonw.exe']) {
          const full = path.join(root, dir, exe)
          try {
            if (fs.statSync(full).isFile()) candidates.push({ cmd: full, args: [] })
          } catch {
            // 不存在则跳过
          }
        }
      }
      for (const exe of ['python.exe', 'pythonw.exe']) {
        const full = path.join(root, exe)
        try {
          if (fs.statSync(full).isFile()) candidates.push({ cmd: full, args: [] })
        } catch {
          // 不存在则跳过
        }
      }
    }
  }

  for (const candidate of candidates) {
    try {
      execFileSync(candidate.cmd, [...candidate.args, '-c', 'import sys;sys.exit(0)'], {
        encoding: 'utf8',
        stdio: 'pipe'
      })
      return candidate
    } catch {
      // 尝试下一个候选
    }
  }
  return null
}

/** 独立解析 ZIP Local File Header 与 Central Directory，用 node:zlib 校验解压与 CRC32 */
function inspectZipWithZlib(buf: Buffer): Map<string, Buffer> {
  const eocdOffset = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  expect(eocdOffset).toBeGreaterThanOrEqual(0)
  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  const result = new Map<string, Buffer>()
  let pos = cdOffset
  for (let idx = 0; idx < totalEntries; idx += 1) {
    expect(buf.readUInt32LE(pos)).toBe(0x02014b50)
    const method = buf.readUInt16LE(pos + 10)
    const expectedCrc = buf.readUInt32LE(pos + 16)
    const compSize = buf.readUInt32LE(pos + 20)
    const uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50)
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const raw = buf.subarray(dataStart, dataStart + compSize)
    const plain = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw)
    expect(plain.length).toBe(uncompSize)
    expect(crc32(plain) >>> 0).toBe(expectedCrc)
    result.set(name, plain)
  }
  return result
}

describe('zip / crc32 / zipEntryName', () => {
  it('CRC32 标准向量校验', () => {
    expect(crc32(Buffer.from('123456789')).toString(16)).toBe('cbf43926')
  })

  it('createZip 产出合法归档并经独立解压与跨实现 CRC 校验', () => {
    const entries = [
      { name: '诊断报告.md', data: Buffer.from('# 诊断报告\n这是内容', 'utf-8') },
      { name: '会话日志/A区.cast', data: Buffer.from(JSON.stringify([0.1, 'o', 'hello']), 'utf-8') },
      { name: '命令历史.txt', data: Buffer.from('uname -a\nuptime\n', 'utf-8') },
      { name: '空文件.txt', data: Buffer.alloc(0) },
      { name: '重复.txt', data: Buffer.from('abcdef'.repeat(5000), 'utf-8') }
    ]

    const zip = createZip(entries, new Date(2026, 9, 14, 17, 0, 0))
    expect(zip.readUInt32LE(0)).toBe(0x04034b50)
    expect(zip.length).toBeGreaterThan(0)
    expect(zip.length).toBeLessThan(30000 * 0.3)

    const parsed = inspectZipWithZlib(zip)
    expect(parsed.size).toBe(5)
    expect(parsed.get('诊断报告.md')?.toString('utf8')).toBe('# 诊断报告\n这是内容')
    expect(parsed.get('会话日志/A区.cast')?.toString('utf8')).toBe(
      JSON.stringify([0.1, 'o', 'hello'])
    )
    expect(parsed.get('空文件.txt')?.length).toBe(0)
    expect(parsed.get('重复.txt')?.toString('utf8')).toHaveLength(30000)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ziptest-'))
    try {
      const zipPath = path.join(tmpDir, 'test.zip')
      const outDir = path.join(tmpDir, 'out')
      fs.writeFileSync(zipPath, zip)
      fs.mkdirSync(outDir)

      const python = findPython()
      if (python) {
        const pyOut = execFileSync(
          python.cmd,
          [
            ...python.args,
            '-c',
            'import zipfile,sys,io;sys.stdout=io.TextIOWrapper(sys.stdout.buffer,encoding="utf-8",errors="replace");z=zipfile.ZipFile(sys.argv[1]);z.extractall(sys.argv[2]);print(z.namelist());print(z.testzip())',
            zipPath,
            outDir
          ],
          { encoding: 'utf8' }
        )
        expect(pyOut).toContain("'诊断报告.md'")
        expect(pyOut).toContain("'会话日志/A区.cast'")
        expect(/None\s*$/.test(pyOut.trim())).toBe(true)
      } else {
        // 无 Python 环境时退化到系统 bsdtar (libarchive) 做跨实现解压校验
        execFileSync('tar', ['-xf', zipPath, '-C', outDir], { encoding: 'utf8' })
      }
      expect(fs.readFileSync(path.join(outDir, '诊断报告.md'), 'utf8')).toBe('# 诊断报告\n这是内容')
      expect(fs.readFileSync(path.join(outDir, '会话日志', 'A区.cast'), 'utf8')).toBe(
        JSON.stringify([0.1, 'o', 'hello'])
      )
      expect(fs.statSync(path.join(outDir, '空文件.txt')).size).toBe(0)
      expect(fs.readFileSync(path.join(outDir, '重复.txt'), 'utf8')).toHaveLength(30000)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('zipEntryName 归档内路径清洗（Zip Slip / NTFS / 拼接双斜杠）与空条目安全处理', () => {
    expect(zipEntryName('配置备份/b1//etc/nginx/nginx.conf')).toBe(
      '配置备份/b1/etc/nginx/nginx.conf'
    )
    expect(zipEntryName('.. ')).toBe('_')
    expect(zipEntryName('/C:/Windows/win.ini')).toBe('C_/Windows/win.ini')
    expect(zipEntryName('/')).toBe('file')
    expect(zipEntryName('')).toBe('file')
    expect(zipEntryName('a\\b\\c.txt')).toBe('a/b/c.txt')

    expect(() => createZip([])).not.toThrow()
  })
})
