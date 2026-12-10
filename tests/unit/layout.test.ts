import type { LayoutSizes } from '@shared/types'
import {
  applyDrag,
  clampPane,
  DEFAULT_LAYOUT,
  isDefaultPane,
  KEYS,
  nudgePane,
  PANE_LABEL,
  PANE_SPECS,
  resolveLayout
} from '@/lib/layout'
import { describe, expect, it } from 'vitest'

describe('layout', () => {
  it('规格表边界、拖拽轴与方向符号符合预期', () => {
    expect(KEYS).toEqual(['sidebar', 'commandRail'])
    expect(PANE_LABEL).toEqual({ sidebar: '侧边栏', commandRail: '命令栏' })
    expect(DEFAULT_LAYOUT).toEqual({ sidebar: 280, commandRail: 400 })
    expect([PANE_SPECS.sidebar.default, PANE_SPECS.sidebar.min, PANE_SPECS.sidebar.max]).toEqual([
      280,
      220,
      520
    ])
    expect([
      PANE_SPECS.commandRail.default,
      PANE_SPECS.commandRail.min,
      PANE_SPECS.commandRail.max
    ]).toEqual([400, 340, 600])
    // 命令栏下限保证三列卡片放得下，上限再宽不如收起
    expect(PANE_SPECS.commandRail.min).toBeGreaterThanOrEqual(340)
    expect(PANE_SPECS.commandRail.max).toBeLessThanOrEqual(600)

    for (const key of KEYS) {
      const sp = PANE_SPECS[key]
      expect(sp.min <= sp.default && sp.default <= sp.max).toBe(true)
      expect(sp.min < sp.max).toBe(true)
      expect(sp.axis).toBe('x')
    }
    expect(PANE_SPECS.sidebar.sign).toBe(1)
    expect(PANE_SPECS.commandRail.sign).toBe(-1)
  })

  it('clampPane 正确取整、夹取上下限并对非法输入回退默认值', () => {
    for (const key of KEYS) {
      const sp = PANE_SPECS[key]
      expect(clampPane(key, sp.default + 20.4)).toBe(sp.default + 20)
      expect(clampPane(key, 10)).toBe(sp.min)
      expect(clampPane(key, 9999)).toBe(sp.max)
      expect([clampPane(key, sp.min), clampPane(key, sp.max)]).toEqual([sp.min, sp.max])
      expect(clampPane(key, undefined)).toBe(sp.default)
      expect(clampPane(key, null)).toBe(sp.default)
      expect(clampPane(key, NaN)).toBe(sp.default)
      expect(clampPane(key, Infinity)).toBe(sp.default)
      expect(clampPane(key, -Infinity)).toBe(sp.default)
      expect(clampPane(key, '' as unknown as number)).toBe(sp.default)
      expect(clampPane(key, true as unknown as number)).toBe(sp.default)
    }
  })

  it('resolveLayout 合并缺省值、夹取越界并兼容忽略老配置多余键', () => {
    expect(resolveLayout(undefined)).toEqual(DEFAULT_LAYOUT)
    expect(resolveLayout({ sidebar: 320 })).toEqual({ sidebar: 320, commandRail: 400 })
    expect(resolveLayout({ commandRail: 500 })).toEqual({ sidebar: 280, commandRail: 500 })
    expect(resolveLayout({ sidebar: -5, commandRail: 9999 })).toEqual({
      sidebar: 220,
      commandRail: 600
    })
    expect(
      resolveLayout({
        sidebar: 300,
        fileTree: 999,
        commandPanel: 999,
        commandPanelHeight: 999
      } as unknown as LayoutSizes)
    ).toEqual({ sidebar: 300, commandRail: 400 })
    expect(resolveLayout({ fileTree: 400 } as unknown as LayoutSizes)).toEqual(DEFAULT_LAYOUT)
  })

  it('applyDrag 按左右栏符号正确换算拖动位移并夹取边界', () => {
    expect(applyDrag('sidebar', 280, 60)).toBe(340)
    expect(applyDrag('sidebar', 280, -60)).toBe(220)
    expect(applyDrag('sidebar', 280, -999)).toBe(220)
    expect(applyDrag('sidebar', 280, 999)).toBe(520)
    expect(applyDrag('sidebar', 300, 0)).toBe(300)
    expect(applyDrag('sidebar', 280, 30.6)).toBe(311)

    expect(applyDrag('commandRail', 380, -60)).toBe(440)
    expect(applyDrag('commandRail', 380, 60)).toBe(340)
    expect(applyDrag('commandRail', 380, 999)).toBe(340)
    expect(applyDrag('commandRail', 380, -999)).toBe(600)
    expect(applyDrag('commandRail', 420, 0)).toBe(420)
    expect(applyDrag('commandRail', 380, -30.6)).toBe(411)
  })

  it('nudgePane 键盘步进与鼠标方向语义一致且受边界约束', () => {
    expect(nudgePane('sidebar', 280, 1)).toBe(296)
    expect(nudgePane('sidebar', 280, -1)).toBe(264)
    expect(nudgePane('sidebar', 280, 1, 40)).toBe(320)
    expect(nudgePane('sidebar', 220, -1)).toBe(220)
    expect(nudgePane('sidebar', 520, 1)).toBe(520)

    // 命令栏在右侧：分隔条向左挪（direction=-1）变宽
    expect(nudgePane('commandRail', 380, -1)).toBe(396)
    expect(nudgePane('commandRail', 380, 1)).toBe(364)
    expect(nudgePane('commandRail', 380, -1, 40)).toBe(420)
    expect(nudgePane('commandRail', 340, 1)).toBe(340)
    expect(nudgePane('commandRail', 600, -1)).toBe(600)
  })

  it('isDefaultPane 区分两栏各自默认值不串栏', () => {
    expect(isDefaultPane('sidebar', 280)).toBe(true)
    expect(isDefaultPane('sidebar', 281)).toBe(false)
    expect(isDefaultPane('commandRail', 400)).toBe(true)
    expect(isDefaultPane('commandRail', 401)).toBe(false)
    expect(isDefaultPane('commandRail', 280)).toBe(false)
    expect(isDefaultPane('sidebar', 400)).toBe(false)
  })

  it('拖动与键盘调整结果经 resolveLayout 往返一致', () => {
    let layout = resolveLayout(undefined)
    layout = { ...layout, sidebar: applyDrag('sidebar', layout.sidebar, 33.7) }
    expect(resolveLayout(layout)).toEqual(layout)

    layout = { ...layout, commandRail: applyDrag('commandRail', layout.commandRail, -41.2) }
    expect(resolveLayout(layout)).toEqual(layout)

    const roundTrip = { ...layout, sidebar: nudgePane('sidebar', layout.sidebar, -1, 24) }
    expect(resolveLayout(roundTrip)).toEqual(roundTrip)
  })

  it('20000 次随机拖动/步进后两栏尺寸始终有限且在合法区间内', () => {
    let broken = 0
    let curSide = 280
    let curRail = 380
    const ss = PANE_SPECS.sidebar
    const rs = PANE_SPECS.commandRail
    for (let i = 0; i < 20000; i += 1) {
      curSide =
        i % 2 === 0
          ? applyDrag('sidebar', curSide, (Math.random() - 0.5) * 600)
          : nudgePane('sidebar', curSide, Math.random() < 0.5 ? -1 : 1, Math.random() * 40)
      curRail =
        i % 2 === 0
          ? applyDrag('commandRail', curRail, (Math.random() - 0.5) * 600)
          : nudgePane('commandRail', curRail, Math.random() < 0.5 ? -1 : 1, Math.random() * 40)
      if (!Number.isFinite(curSide) || curSide < ss.min || curSide > ss.max) broken += 1
      if (!Number.isFinite(curRail) || curRail < rs.min || curRail > rs.max) broken += 1
    }
    expect(broken).toBe(0)
  })

  it('1280 窗口下两栏默认值与上限均不会挤死主终端区', () => {
    // 命令栏默认 400 后主区仍有 552px，按 540px 不出现横向挤压的下限守卫
    expect(1280 - 48 - DEFAULT_LAYOUT.sidebar - DEFAULT_LAYOUT.commandRail).toBeGreaterThanOrEqual(
      540
    )
    expect(1280 - PANE_SPECS.sidebar.max - PANE_SPECS.commandRail.max - 48).toBeGreaterThan(0)
  })
})
