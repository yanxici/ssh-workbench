/*
 * 基础 UI 控件聚合门面：调用方一律从 '@/components/ui' 引入，
 * 具体实现按职责分散在同目录子模块（弹窗 / 表单 / 组合框 / 右键菜单 / 通知），
 * 子模块之间只允许单向依赖（Dialogs → FormControls），不得反向引用本门面。
 */
export { BrandMark } from './BrandMark'
export { Modal, ConfirmDialog, PromptDialog } from './Dialogs'
export { Field, FieldRow, Segmented, Toggle, EmptyState } from './FormControls'
export { Combobox } from './Combobox'
export { ContextMenu, useContextMenu, type MenuEntry } from './ContextMenu'
export { ToastHost } from './Toast'
export { ProgressBar, type ProgressTone, type ProgressSize } from './ProgressBar'
export { StatusDot, STATUS_TONE, type StatusTone } from './StatusDot'
export { GlassSurface, type GlassLevel, type GlassSurfaceProps } from './GlassSurface'
