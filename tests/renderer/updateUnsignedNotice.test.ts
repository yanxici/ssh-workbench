import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  enSettingsUpdateChannel,
  zhSettingsUpdateChannel
} from '@/i18n/locales/settings/updateChannel'

describe('更新未签名风险提示透明化', () => {
  it('中英文词典均明确提示未代码签名且同源校验无法防分发源失陷', () => {
    const zh = zhSettingsUpdateChannel['update.unsignedWarning']
    const en = enSettingsUpdateChannel['update.unsignedWarning']

    expect(zh).toContain('未进行代码签名')
    expect(zh).toContain('下载完整性')
    expect(zh).toContain('分发源失陷')

    expect(en).toMatch(/not code-signed/i)
    expect(en).toMatch(/download integrity/i)
    expect(en).toMatch(/compromised distribution source/i)

    // 重启安装确认弹窗文案完整且占位符合法
    for (const dict of [zhSettingsUpdateChannel, enSettingsUpdateChannel]) {
      expect(dict['update.installConfirm.title'].length).toBeGreaterThan(0)
      expect(dict['update.installConfirm.body']).toContain('{version}')
      expect(dict['update.installConfirm.proceed'].length).toBeGreaterThan(0)
      expect(dict['update.installConfirm.cancel'].length).toBeGreaterThan(0)
    }
  })

  it('设置页与标题栏更新入口在 downloaded 阶段均展示未签名提示并走二次确认弹窗', () => {
    const root = process.cwd()
    const section = readFileSync(
      join(root, 'src/renderer/src/components/settings/UpdateSection.tsx'),
      'utf8'
    )
    const badge = readFileSync(
      join(root, 'src/renderer/src/components/layout/UpdateBadge.tsx'),
      'utf8'
    )
    const modal = readFileSync(
      join(root, 'src/renderer/src/components/settings/UpdateInstallConfirmModal.tsx'),
      'utf8'
    )

    // 确认条与确认弹窗都挂上了未签名提示，且按钮不再直接绕过弹窗调 install()
    expect(modal).toContain("t('update.unsignedWarning')")
    expect(modal).toContain("t('update.installConfirm.title')")

    for (const src of [section, badge]) {
      expect(src).toContain('UpdateUnsignedNotice')
      expect(src).toContain('UpdateInstallConfirmModal')
      expect(src).toContain('setConfirmInstallOpen(true)')
      // 反例检查：主按钮不能直接 onClick={() => void install()} 绕过确认弹窗
      expect(src).not.toMatch(/onClick=\{\(\)\s*=>\s*void install\(\)\}/)
    }
  })
})
