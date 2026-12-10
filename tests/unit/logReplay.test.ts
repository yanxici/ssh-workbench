import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => env.userData,
    getVersion: () => '0.0.0-test',
    getName: () => 'ssh-workbench-test',
    isPackaged: false
  }
}))

import type { CastEvent } from '../../src/main/native/castIndex'
import { resetNativeForTests } from '../../src/main/native/loader'
import {
  closeAllCastLogs,
  closeCastLog,
  openCastLog,
  openCastLogCount,
  readCastLog
} from '../../src/main/store/castLogStore'

const HEADER = '{"version":2,"width":120,"height":32,"timestamp":1700000000,"title":"A区"}'
const NORMAL_LINES = [
  HEADER,
  '[0.1,"o","hello\\n"]',
  '[0.2,"i","ls\\r"]',
  'oops not json',
  '',
  '[0.3,"o","中文 😀 \\u001b[32mok\\u001b[0m"]',
  '[0.4,"o","quote \\" slash \\\\ newline \\n"]',
  '[1.0,"o","last-without-newline"]'
]

interface PlainCastEvent {
  t: number
  kind: 'o' | 'i'
  data: string
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function useNative(enabled: boolean): void {
  process.env.PORTIX_NATIVE = enabled ? '1' : '0'
  resetNativeForTests()
}

/** 旧渲染层实现：整份字符串 + split + JSON.parse，作为正确性基准。 */
function parseLegacy(content: string): { events: PlainCastEvent[]; duration: number; badLines: number } {
  const lines = content.split('\n').filter((line) => line.trim())
  const events: PlainCastEvent[] = []
  let duration = 0
  let badLines = 0
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (idx === 0) continue
    try {
      const row = JSON.parse(lines[idx]) as unknown
      if (Array.isArray(row) && typeof row[0] === 'number' && typeof row[2] === 'string') {
        events.push({ t: row[0], kind: row[1] === 'i' ? 'i' : 'o', data: row[2] })
        duration = Math.max(duration, row[0])
      } else {
        badLines += 1
      }
    } catch {
      badLines += 1
    }
  }
  return { events, duration, badLines }
}

function writeCast(name: string, lines: string[], trailingNewline = true): string {
  const dir = join(env.userData, 'sessions')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  const body = lines.join('\n') + (trailingNewline && lines.length > 0 ? '\n' : '')
  writeFileSync(file, body)
  return file
}

async function readAll(handleId: string, page: number): Promise<CastEvent[]> {
  const out: CastEvent[] = []
  let start = 0
  for (let guard = 0; guard < 1000; guard += 1) {
    const chunk = await readCastLog({ handleId, start, limit: page })
    out.push(...chunk.events)
    if (chunk.done || chunk.events.length === 0) break
    start = chunk.nextIndex
  }
  return out
}

function stripIndex(events: CastEvent[]): PlainCastEvent[] {
  return events.map((event) => ({ t: event.t, kind: event.kind, data: event.data }))
}

async function openAndRead(file: string, page = 2) {
  const session = await openCastLog(file)
  const events = await readAll(session.handleId, page)
  const meta = session.meta
  closeCastLog(session.handleId)
  return { meta, events }
}

describe('castLogStore log replay', () => {
  let origNative: string | undefined
  let origIdle: string | undefined
  let normalFile = ''

  beforeAll(() => {
    origNative = process.env.PORTIX_NATIVE
    origIdle = process.env.PORTIX_LOG_INDEX_IDLE_MS
    env.userData = mkdtempSync(join(tmpdir(), 'sw-replay-'))
    normalFile = writeCast('20261203-120000-normal.cast', NORMAL_LINES, false)
  })

  afterEach(() => {
    closeAllCastLogs()
    if (origIdle === undefined) delete process.env.PORTIX_LOG_INDEX_IDLE_MS
    else process.env.PORTIX_LOG_INDEX_IDLE_MS = origIdle
  })

  afterAll(() => {
    closeAllCastLogs()
    if (origNative === undefined) delete process.env.PORTIX_NATIVE
    else process.env.PORTIX_NATIVE = origNative
    if (origIdle === undefined) delete process.env.PORTIX_LOG_INDEX_IDLE_MS
    else process.env.PORTIX_LOG_INDEX_IDLE_MS = origIdle
    resetNativeForTests()
    if (env.userData) {
      rmSync(env.userData, { recursive: true, force: true })
      env.userData = ''
    }
  })

  it('Rust 索引与 JS 回退均与旧 parse 基准完全一致（分页、时间窗、重播与 UTF-8/Emoji/转义）', async () => {
    if (process.env.PORTIX_EXPECT_NATIVE === '1') {
      expect(origNative, 'PORTIX_NATIVE=0 时原生路由断言必须变红').not.toBe('0')
    }
    const legacy = parseLegacy(readFileSync(normalFile, 'utf8'))
    expect(legacy.events).toHaveLength(5)

    for (const [label, native] of [
      ['Rust', true],
      ['JS 回退', false]
    ] as const) {
      useNative(native)
      const session = await openCastLog(normalFile)
      const { meta } = session
      expect(meta.events, label).toBe(legacy.events.length)
      expect(Math.abs(meta.duration - legacy.duration), label).toBeLessThan(1e-9)
      expect(meta.engine, label).toBe(native ? 'rust' : 'js')
      expect(meta.title, label).toBe('A区')
      expect(meta.width, label).toBe(120)
      expect(meta.height, label).toBe(32)

      const events = await readAll(session.handleId, 2)
      expect(stripIndex(events), label).toEqual(legacy.events)
      expect(events.map((event) => event.index), label).toEqual([0, 1, 2, 3, 4])
      expect(events[0]?.t, label).toBe(0.1)
      expect(events[events.length - 1]?.t, label).toBe(1.0)

      const windowChunk = await readCastLog({ handleId: session.handleId, from: 0.35, limit: 2 })
      expect(windowChunk.events.map((event) => event.t), label).toEqual([0.4, 1.0])

      const replayChunk = await readCastLog({ handleId: session.handleId, from: 0, limit: 3 })
      expect(replayChunk.events).toHaveLength(3)
      expect(replayChunk.events[0]?.t, label).toBe(0.1)
      expect(replayChunk.nextIndex, label).toBe(3)

      expect(events[0]?.data, label).toBe('hello\n')
      expect(events[2]?.data, label).toBe('中文 😀 \u001b[32mok\u001b[0m')
      expect(events[3]?.data, label).toBe('quote " slash \\ newline \n')

      closeCastLog(session.handleId)
    }
  })

  it('跳过空 kind 行且 Rust 与 JS 回退结果完全一致', async () => {
    const file = writeCast('20261203-120000-empty-kind.cast', [
      HEADER,
      '[0.1,"o","before"]',
      '[0.2,"","ghost"]',
      '[0.3,"o","after"]'
    ])
    const results: Record<string, PlainCastEvent[]> = {}
    for (const [label, native] of [
      ['Rust', true],
      ['JS 回退', false]
    ] as const) {
      useNative(native)
      const { meta, events } = await openAndRead(file, 10)
      results[label] = stripIndex(events)
      expect(meta.events, label).toBe(2)
      expect(events, label).toHaveLength(2)
      expect(events[0]?.index, label).toBe(0)
      expect(events[1]?.index, label).toBe(1)
      expect(events[0]?.data, label).toBe('before')
      expect(events[1]?.data, label).toBe('after')
    }
    expect(results.Rust).toEqual(results['JS 回退'])
  })

  it('空文件与仅含 header 的文件均返回 0 事件', async () => {
    for (const [name, lines] of [
      ['empty.cast', [] as string[]],
      ['header-only.cast', [HEADER]]
    ] as const) {
      const file = writeCast(`20261203-120000-${name}`, [...lines])
      for (const [label, native] of [
        ['Rust', true],
        ['JS', false]
      ] as const) {
        useNative(native)
        const { meta, events } = await openAndRead(file)
        expect(meta.events, `${label} ${name}`).toBe(0)
        expect(events, `${label} ${name}`).toHaveLength(0)
      }
    }
  })

  it('2MB 超大单行事件完整读取且不串行', async () => {
    const payload = 'x'.repeat(2 * 1024 * 1024)
    const file = writeCast('20261203-120000-large.cast', [
      HEADER,
      `[0.1,"o","${payload}"]`,
      '[0.2,"o","after"]'
    ])
    for (const [label, native] of [
      ['Rust', true],
      ['JS', false]
    ] as const) {
      useNative(native)
      const { events } = await openAndRead(file, 10)
      expect(events, label).toHaveLength(2)
      expect(events[0]?.data.length, label).toBe(payload.length)
      expect(events[1]?.data, label).toBe('after')
    }
  })

  it('目录外路径被路径白名单拒绝', async () => {
    useNative(true)
    await expect(openCastLog(join(env.userData, 'outside.cast'))).rejects.toThrow(/非法日志路径/)
  })

  it('句柄上限 4 淘汰最旧句柄，且空闲超时后自动释放', async () => {
    useNative(true)
    process.env.PORTIX_LOG_INDEX_IDLE_MS = '60000'
    closeAllCastLogs()

    const files: string[] = []
    for (let idx = 0; idx < 5; idx += 1) {
      files.push(writeCast(`20261203-12000${idx}-h${idx}.cast`, [HEADER, `[0.${idx + 1},"o","${idx}"]`]))
    }
    const opened = []
    for (const file of files) opened.push(await openCastLog(file))

    expect(openCastLogCount()).toBe(4)
    await expect(readCastLog({ handleId: opened[0].handleId, start: 0, limit: 1 })).rejects.toThrow(/已关闭/)
    const newest = await readCastLog({ handleId: opened[4].handleId, start: 0, limit: 1 })
    expect(newest.events).toHaveLength(1)
    expect(newest.events[0]?.data).toBe('4')

    process.env.PORTIX_LOG_INDEX_IDLE_MS = '40'
    const idleSession = await openCastLog(files[4])
    await sleep(160)
    expect(openCastLogCount()).toBe(3)
    await expect(readCastLog({ handleId: idleSession.handleId, start: 0, limit: 1 })).rejects.toThrow(/已关闭/)

    closeAllCastLogs()
    expect(openCastLogCount()).toBe(0)
  })

  it('并发打开 8 个日志不超过上限 4 且全部返回独立句柄', async () => {
    useNative(true)
    process.env.PORTIX_LOG_INDEX_IDLE_MS = '60000'
    const concurrentFiles: string[] = []
    for (let idx = 0; idx < 8; idx += 1) {
      concurrentFiles.push(
        writeCast(`20261203-120010-c${idx}.cast`, [HEADER, `[0.${idx + 1},"o","c${idx}"]`])
      )
    }
    const concurrent = await Promise.all(concurrentFiles.map((file) => openCastLog(file)))
    expect(openCastLogCount()).toBe(4)
    expect(new Set(concurrent.map((session) => session.handleId)).size).toBe(8)
  })

  it('回退模式一致性：同一文件 Rust 与 JS 全量事件 JSON 完全一致', async () => {
    useNative(true)
    const nativeAll = await openAndRead(normalFile, 3)
    useNative(false)
    const jsAll = await openAndRead(normalFile, 3)
    expect(stripIndex(nativeAll.events)).toEqual(stripIndex(jsAll.events))
  })
})
