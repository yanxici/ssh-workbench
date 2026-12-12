import type { ColorThemeId } from '@shared/types'
import type { ITheme } from '@xterm/xterm'

/** 界面外壳的语义色变量（R G B 三通道） */
export interface ThemeVars {
  /** 最外层窗口骨架（标题栏、活动栏、设置左轨） */
  chrome: string
  /** 主内容画布（终端舞台、激活标签、欢迎页） */
  app: string
  /** 导航与工具面板层（侧栏、命令栏、状态栏） */
  panel: string
  /** 浮起控件与卡片层（命令卡、输入框、胶囊控件） */
  raised: string
  hover: string
  edge: string
  'edge-soft': string
  ink: string
  'ink-2': string
  'ink-3': string
  /** 品牌结构指示色（活动栏 2px 条、激活标签指示条、连接行 hover 左竖条） */
  brand: string
  /** brand 之上的文字色，与 brand 对比度必须 >= 4.5:1 */
  'on-brand': string
  /** 选中行 / 柔和激活底色 */
  select: string
  /** 主交互强调色（主按钮、焦点环、亮底前景强调图标） */
  accent: string
  /** accent 之上的文字色（.btn-primary），与 accent 对比度必须 >= 4.5:1 */
  'on-accent': string
  success: string
  warning: string
  danger: string
  /** 液态玻璃主底色（配合 --glass-wash-* 使用） */
  glass: string
  /** 液态玻璃次级底色（浮层与分组卡） */
  'glass-2': string
  /** 玻璃边光色（配合 --glass-edge-a 使用） */
  'glass-edge': string
  /** 玻璃顶部高光色（配合 --glass-hi-a 使用） */
  'glass-hi': string
}

export interface ThemeVariant {
  vars: ThemeVars
  terminal: ITheme
}

export interface ColorThemeDef {
  id: ColorThemeId
  name: string
  /** 设置面板色板预览用的代表色 */
  swatch: [string, string, string]
  /** 风格标签（英文，避免新增 i18n 债务） */
  tagline: string
  dark: ThemeVariant
  light: ThemeVariant
}
