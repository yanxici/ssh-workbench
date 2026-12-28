import { describe, expect, it } from 'vitest'
import { validateIpcArgs } from '../../src/main/ipc/validators'

const baseCmd = {
  name: '重启服务',
  command: '',
  group: '默认',
  confirmRequired: false,
  variables: []
}

describe('validators P0 regressions', () => {
  it('cmd:save 允许带有效步骤的宏命令使用空 command', () => {
    expect(validateIpcArgs('cmd:save', [{ ...baseCmd, steps: ['uptime'] }])).toBeNull()
    expect(validateIpcArgs('cmd:save', [{ ...baseCmd, steps: ['  ', 'ls -la'] }])).toBeNull()
  })

  it('cmd:save 拒绝空步骤/纯空白步骤/非宏空 command 与非法 steps 类型', () => {
    expect(validateIpcArgs('cmd:save', [{ ...baseCmd }])).not.toBeNull()
    expect(validateIpcArgs('cmd:save', [{ ...baseCmd, steps: [] }])).not.toBeNull()
    expect(validateIpcArgs('cmd:save', [{ ...baseCmd, steps: ['   ', '\t'] }])).not.toBeNull()
    expect(validateIpcArgs('cmd:save', [{ ...baseCmd, steps: [123] }])).not.toBeNull()
    expect(validateIpcArgs('cmd:save', [{ ...baseCmd, steps: ['ok'], command: 42 }])).not.toBeNull()
  })

  it('conn:import-apply 放行 skip / overwrite / replace 并拒绝其他模式', () => {
    expect(validateIpcArgs('conn:import-apply', ['/tmp/a.swconn', undefined, 'skip'])).toBeNull()
    expect(validateIpcArgs('conn:import-apply', ['/tmp/a.swconn', 'pwd', 'overwrite'])).toBeNull()
    expect(validateIpcArgs('conn:import-apply', ['/tmp/a.swconn', 'pwd', 'replace'])).toBeNull()
    const bad = validateIpcArgs('conn:import-apply', ['/tmp/a.swconn', undefined, 'merge'])
    expect(bad).toContain('replace')
  })
})
