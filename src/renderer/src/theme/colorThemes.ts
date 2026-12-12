/**
 * 配色主题定义 —— 界面外壳与终端调色板共用的唯一事实来源。
 *
 * 设计：每个主题都提供 dark / light 两套「四级表面变量表 + 终端调色板」，
 * 与 settings.theme（亮色默认 / 暗色 / 跟随系统）正交组合，任意搭配都成立。
 *
 * 四级表面层级：
 *   chrome（最外层顶栏与活动栏）→ panel（侧栏/命令栏/状态栏）→ app（终端画布与激活标签）→ raised（卡片/输入框）
 * 颜色全部以「R G B」三通道书写，配合 Tailwind 的 <alpha-value> 实现透明度。
 */

import type { ITheme } from '@xterm/xterm'
import { tNow } from '../i18n/core'
import { DRACULA, MONO, SOLARIZED } from './colorThemes/presets'
import type { ColorThemeDef, ThemeVariant, ThemeVars } from './colorThemes/types'

export type { ColorThemeDef, ThemeVariant, ThemeVars }

/* ------------------------------------------------------------------ *
 *  Portix 默认（内部 ID 保留 vscode 兼容旧配置文件）
 *
 *  Qoder 四级中性石墨层次 + 单一翡翠绿（亮 #0A7E5C / 暗 #2ED39A）：
 *  brand 与 accent 收敛统一，彻底消除旧版荧光绿 + 皇家蓝的视觉分裂。
 * ------------------------------------------------------------------ */

const VSCODE: ColorThemeDef = {
  id: 'vscode',
  get name() {
    return tNow('common.theme.vscode')
  },
  swatch: ['#ffffff', '#047857', '#000000'],
  tagline: 'Pure black & white with emerald accents',
  light: {
    vars: {
      chrome: '252 252 252', // #FCFCFC near-pure white chrome
      app: '255 255 255', // #FFFFFF pure white canvas
      panel: '255 255 255', // #FFFFFF pure white sidebars & statusbar
      raised: '255 255 255', // #FFFFFF pure white cards & inputs
      hover: '242 250 246', // #F2FAF6 crisp mint-tinted hover
      edge: '226 226 226', // #E2E2E2 crisp hairline border
      'edge-soft': '240 240 240', // #F0F0F0 subtle border
      ink: '0 0 0', // #000000 jet black primary text
      'ink-2': '24 24 24', // #181818 deep black body text
      'ink-3': '92 92 92', // #5C5C5C crisp charcoal secondary
      brand: '4 120 87', // #047857 Portix emerald (5.48:1 vs white)
      'on-brand': '255 255 255',
      select: '236 253 245', // #ECFDF5 crystal mint selection
      accent: '4 120 87', // #047857 unified emerald accent
      'on-accent': '255 255 255',
      success: '5 150 105', // #059669
      warning: '180 83 9', // #B45309
      danger: '220 38 38', // #DC2626
      glass: '255 255 255',
      'glass-2': '248 250 252',
      'glass-edge': '12 14 18',
      'glass-hi': '255 255 255'
    },
    terminal: {
      background: '#FFFFFF',
      foreground: '#000000',
      cursor: '#047857',
      cursorAccent: '#FFFFFF',
      selectionBackground: 'rgba(4, 120, 87, 0.16)',
      black: '#000000',
      red: '#DC2626',
      green: '#047857',
      yellow: '#B45309',
      blue: '#1D4ED8',
      magenta: '#7C3AED',
      cyan: '#0E7490',
      white: '#737373',
      brightBlack: '#525252',
      brightRed: '#EF4444',
      brightGreen: '#059669',
      brightYellow: '#D97706',
      brightBlue: '#2563EB',
      brightMagenta: '#8B5CF6',
      brightCyan: '#06B6D4',
      brightWhite: '#000000'
    }
  },
  dark: {
    vars: {
      chrome: '6 6 6', // #060606 near-pure black chrome
      app: '0 0 0', // #000000 pure black canvas
      panel: '0 0 0', // #000000 pure black sidebars & statusbar
      raised: '10 10 10', // #0A0A0A deep black cards & inputs
      hover: '16 28 22', // #101C16 subtle dark emerald hover
      edge: '34 34 34', // #222222 crisp hairline border
      'edge-soft': '24 24 24', // #181818
      ink: '255 255 255', // #FFFFFF pure white primary text
      'ink-2': '224 224 224', // #E0E0E0 bright crisp body text
      'ink-3': '148 148 148', // #949494 legible secondary
      brand: '46 211 154', // #2ED39A emerald (10.9:1 vs black)
      'on-brand': '0 0 0',
      select: '8 42 31', // #082A1F deep emerald selection
      accent: '46 211 154',
      'on-accent': '0 0 0',
      success: '46 211 154',
      warning: '250 204 21',
      danger: '248 113 113',
      glass: '22 24 28',
      'glass-2': '14 16 20',
      'glass-edge': '255 255 255',
      'glass-hi': '255 255 255'
    },
    terminal: {
      background: '#000000',
      foreground: '#FFFFFF',
      cursor: '#2ED39A',
      cursorAccent: '#000000',
      selectionBackground: 'rgba(46, 211, 154, 0.24)',
      black: '#1D2129',
      red: '#F87171',
      green: '#2ED39A',
      yellow: '#F5B942',
      blue: '#60A5FA',
      magenta: '#A78BFA',
      cyan: '#38BDF8',
      white: '#DCE3EC',
      brightBlack: '#6B7686',
      brightRed: '#FCA5A5',
      brightGreen: '#5CE5B5',
      brightYellow: '#FDE047',
      brightBlue: '#93C5FD',
      brightMagenta: '#C4B5FD',
      brightCyan: '#67E8F9',
      brightWhite: '#F8FAFC'
    }
  }
}

export const COLOR_THEMES: ColorThemeDef[] = [VSCODE, MONO, SOLARIZED, DRACULA]

const BY_ID = new Map<string, ColorThemeDef>(COLOR_THEMES.map((t) => [t.id, t]))

/** 取主题定义；未知 id 回落到 Portix 默认 */
export function getColorTheme(id: string | undefined): ColorThemeDef {
  return (id && BY_ID.get(id)) || VSCODE
}

/** 取某主题在指定明暗下的变体 */
export function getThemeVariant(id: string | undefined, dark: boolean): ThemeVariant {
  const def = getColorTheme(id)
  return dark ? def.dark : def.light
}

/** 终端调色板（与界面配色联动） */
export function getXtermTheme(id: string | undefined, dark: boolean): ITheme {
  return getThemeVariant(id, dark).terminal
}
