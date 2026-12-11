import { PANELS, type PanelId } from './panelRegistry'

/**
 * 面板互斥开关。
 *
 * 9 个功能面板都在 App.tsx 里以 `{open && <Panel />}` 平铺挂载、同一个 --z-panel 层，
 * 谁盖住谁由挂载顺序决定，跟"哪个后打开"无关。于是"从 A 面板跳到 B 面板"
 * （传输记录里点定位、档案里点诊断……）会出现两种坏结果：新面板在底下默默打开，
 * 用户完全看不见；或者两个面板叠着，Esc 只关掉其中一个。
 *
 * 所有"跨面板跳转"都走这里：先关掉其余全部，再打开目标。
 */
/** 关掉除 keep 以外的所有功能面板 */
export function closePanelsExcept(keep: PanelId): void {
  for (const panel of PANELS) {
    if (panel.id !== keep) panel.close()
  }
}
