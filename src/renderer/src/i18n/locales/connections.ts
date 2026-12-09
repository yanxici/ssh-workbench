// connections 词典入口：按界面职责拆分到 ./connections/*，此处按原键顺序合并重导出
// 拆分原因：原单文件约 37 KB，中文每字 3 字节，超出 20 KB 文件体积门禁
import { enConnectionsEditor, zhConnectionsEditor } from './connections/editor'
import { enConnectionsEditorFields, zhConnectionsEditorFields } from './connections/editorFields'
import { enConnectionsSidebar, zhConnectionsSidebar } from './connections/sidebar'
import { enConnectionsTransfer, zhConnectionsTransfer } from './connections/transfer'

export const zhConnections = {
  ...zhConnectionsTransfer,
  ...zhConnectionsSidebar,
  ...zhConnectionsEditor,
  ...zhConnectionsEditorFields
} as const

export const enConnections: Record<keyof typeof zhConnections, string> = {
  ...enConnectionsTransfer,
  ...enConnectionsSidebar,
  ...enConnectionsEditor,
  ...enConnectionsEditorFields
}
