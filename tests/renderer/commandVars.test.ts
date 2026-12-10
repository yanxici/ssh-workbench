import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { CommandVariable } from '@shared/types'
import { extractVarNames, syncCommandVariables } from '@/lib/commandVariables'

const time: CommandVariable = {
  name: 'time',
  type: 'text',
  defaultValue: '2026-11-30 08:00',
  required: true
}

describe('syncCommandVariables', () => {
  it('keeps defaultValue / required on hydration', () => {
    expect(syncCommandVariables('echo {{time}}', [time])[0].defaultValue).toBe(time.defaultValue)
    expect(syncCommandVariables('echo {{time}}', [time])[0].required).toBe(true)
    expect(syncCommandVariables('echo {{time}}', [time])).toEqual([time])
  })

  it('adds new variables with defaults and keeps existing config', () => {
    const added = syncCommandVariables('a {{a}} b {{b}}', [
      { name: 'a', type: 'text', defaultValue: 'A', required: true }
    ])
    expect(added[1]).toEqual({ name: 'b', type: 'text', required: false })
    expect(added[0]).toEqual({ name: 'a', type: 'text', defaultValue: 'A', required: true })
  })

  it('removes variables deleted from text', () => {
    expect(
      syncCommandVariables('only {{a}}', [
        { name: 'a', type: 'text' },
        { name: 'b', type: 'text', defaultValue: 'B', required: true }
      ]).map((v) => v.name)
    ).toEqual(['a'])
  })

  it('follows text order', () => {
    expect(
      syncCommandVariables('{{b}} {{a}}', [
        { name: 'a', type: 'text', defaultValue: 'A' },
        { name: 'b', type: 'text', defaultValue: 'B' }
      ]).map((v) => v.name)
    ).toEqual(['b', 'a'])
  })

  it('handles empty / no-var commands and spaced placeholders', () => {
    expect(syncCommandVariables('', [time])).toEqual([])
    expect(syncCommandVariables('run', [time])).toEqual([])
    expect(syncCommandVariables('echo {{ time }}', [time])[0]).toEqual(time)
  })

  it('does not mutate previous', () => {
    const previous: CommandVariable[] = [{ name: 'a', type: 'text', defaultValue: 'A', required: true }]
    const snapshot = JSON.stringify(previous)
    syncCommandVariables('{{a}} {{b}}', previous)
    expect(JSON.stringify(previous)).toBe(snapshot)
  })
})

describe('extractVarNames', () => {
  it('dedupes, allows spaces, ignores invalid names', () => {
    expect(extractVarNames('{{x}} {{x}}')).toEqual(['x'])
    expect(extractVarNames('{{ time }}')).toEqual(['time'])
    expect(extractVarNames('{{1bad}} {{good}}')).toEqual(['good'])
  })
})

describe('CommandEditor call sites', () => {
  // 旧写法（effect 同步）会让上面的纯函数修复全部失效，这里静态钉住调用点
  const editor = readFileSync(
    resolve(__dirname, '../../src/renderer/src/components/commands/CommandEditor.tsx'),
    'utf8'
  )
  const lines = editor.split(/\r?\n/)

  it('hydration passes initial.variables into syncCommandVariables', () => {
    const hydrate = lines.find((l) => l.includes('setVariables(syncCommandVariables('))
    expect(hydrate).toBeDefined()
    expect(hydrate ?? '').toContain('initial?.variables')
  })

  it('text change passes prev', () => {
    expect(lines.some((l) => l.includes('syncCommandVariables(next, prev)'))).toBe(true)
  })

  it('no longer syncs via detectedKey effect or useMemo-derived names', () => {
    expect(editor.includes('detectedKey')).toBe(false)
    expect(!/useMemo\(/.test(editor) || !editor.includes('detectedNames')).toBe(true)
  })
})
