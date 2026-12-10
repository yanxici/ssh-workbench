import { describe, expect, it } from 'vitest'
import { formatDateTime, generateHtml, generateMarkdown } from '../../src/main/util/reportFormat'
import { BUILTIN_DIAG_SECTIONS, DIAG_GROUP_ORDER } from '../../src/main/data/diagTemplates'
import type { DiagReport } from '@shared/types'

const startedAt = new Date(2026, 9, 14, 16, 30, 0).getTime()
const finishedAt = startedAt + 41_000

const sampleReport: DiagReport = {
  id: '20261014-163000-A区',
  title: 'A区 · 192.168.1.20',
  connectionName: 'A区',
  host: '192.168.1.20',
  username: 'share',
  startedAt,
  finishedAt,
  sectionCount: 4,
  okCount: 3,
  problemCount: 1,
  size: 0,
  sections: [
    {
      sectionId: 'sys.info',
      name: '系统信息',
      group: '系统',
      command: 'uname -a; echo ---; hostname',
      status: 'done',
      output: 'Linux host 4.19.90 #1 SMP <aarch64> GNU/Linux\n---\nfactory01\n',
      exitCode: 0,
      durationMs: 120
    },
    {
      sectionId: 'cpu.top',
      name: 'CPU 占用 Top',
      group: 'CPU',
      command: 'top -b -n 1 | head -5',
      status: 'done',
      output: '令牌 <script>alert(1)</script> & "引号" \'单引号\'\n```\n嵌套围栏测试\n```\n',
      exitCode: 0,
      durationMs: 310
    },
    {
      sectionId: 'klog.errors',
      name: '内核错误扫描',
      group: '内核日志',
      command: "dmesg | grep -iE 'error|fail'",
      status: 'error',
      output: '',
      error: 'sh: dmesg: Permission denied',
      exitCode: 126,
      durationMs: 45
    },
    {
      sectionId: 'hw.temp',
      name: '温度传感器',
      group: '硬件',
      command: 'cat /sys/class/thermal/thermal_zone0/temp',
      status: 'timeout',
      output: '',
      exitCode: null,
      durationMs: 12000
    }
  ]
}

describe('reportFormat / diagTemplates', () => {
  it('Markdown 报告结构、嵌套围栏升级、超时与 stderr 引用块', () => {
    const md = generateMarkdown(sampleReport)
    expect(md).toContain('# 诊断报告 · A区 · 192.168.1.20')
    expect(md).toContain('192.168.1.20')
    expect(md).toContain('share')
    expect(md).toContain('共 4 项：正常 3 / 异常 1')
    expect(md.indexOf('## 系统')).toBeLessThan(md.indexOf('## CPU'))
    expect(md.indexOf('## CPU')).toBeLessThan(md.indexOf('## 内核日志'))
    expect(md).toContain('```sh')
    expect(md).toContain('````')
    expect(md).toContain('### ⚠️ 温度传感器')
    expect(md).toContain('**超时**')
    expect(md).toContain('> sh: dmesg: Permission denied')
    expect(md).toContain(formatDateTime(finishedAt))
  })

  it('HTML 报告自包含、XSS 转义与状态卡片渲染', () => {
    const html = generateHtml(sampleReport)
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('</html>')
    expect(html).not.toContain('<link')
    expect(html).not.toContain('<script')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert')
    expect(html).toContain('&quot;引号&quot;')
    expect(html).toContain('&#39;单引号&#39;')
    expect(html).toContain('&lt;aarch64&gt;')
    expect(html).toContain('正常 3')
    expect(html).toContain('异常 1')
    expect(html).toContain('card bad')
    expect(html).toContain('超时')
    expect(html).toContain('class="err"')
    expect(html).toContain('class="errlabel"')
    expect(html).toContain('uname -a; echo ---; hostname')
  })

  it('内置诊断模板完整性与分组/超时约束', () => {
    const ids = BUILTIN_DIAG_SECTIONS.map((sec) => sec.id)
    expect(BUILTIN_DIAG_SECTIONS.length).toBeGreaterThanOrEqual(25)
    expect(new Set(ids).size).toBe(ids.length)
    expect(BUILTIN_DIAG_SECTIONS.every((sec) => DIAG_GROUP_ORDER.includes(sec.group))).toBe(true)
    expect(BUILTIN_DIAG_SECTIONS.every((sec) => sec.command.trim().length > 0)).toBe(true)
    expect(BUILTIN_DIAG_SECTIONS.every((sec) => sec.builtin === true)).toBe(true)
    expect(
      ['系统', 'CPU', '内存', '存储', '网络', '进程', '内核日志', '硬件', '固件'].every((grp) =>
        BUILTIN_DIAG_SECTIONS.some((sec) => sec.group === grp)
      )
    ).toBe(true)
    expect(
      BUILTIN_DIAG_SECTIONS.every((sec) => sec.timeoutMs >= 1000 && sec.timeoutMs <= 120000)
    ).toBe(true)
  })
})
