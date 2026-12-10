/*
 * SFTP store 薄门面：实现按领域拆在 stores/sftp/ 下
 * （常量与纯工具 / 状态类型 / 导航 / 上传下载 / 传输进度 / 编辑器 / 编辑器保存 /
 *  大日志 / 文件操作 / store 本体与会话关闭清理）。
 * 这里只做再导出，保持拆分前的对外导出面完全不变；子模块不得反向 import 本文件。
 */
export {
  MAX_EDITOR_TABS,
  OPEN_EDITOR_SLOW_MS,
  busyPathKey,
  fileTabKey,
  type EditorConflict,
  type EditorTabMeta,
  type UploadResult
} from './sftp/constants'
export { useSftpStore } from './sftp/store'
