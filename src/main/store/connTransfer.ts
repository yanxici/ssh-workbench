/**
 * 连接导出 / 导入：把连接发给同事，对方导入后直接可用。
 *
 * 为什么不能直接拷数据目录：密码用 safeStorage（Windows DPAPI）加密，只有本机本账户能解开；
 * 私钥记录的是本机绝对路径。所以导出时把密码解密、私钥内容一起打包；
 * 导入时在对方机器上用对方账户重新加密，私钥写进对方数据目录并改写路径。
 *
 * 文件格式（JSON）：
 *   不加口令：{ format, version, encrypted: false, payload }
 *   加口令：  { format, version, encrypted: true, kdf, cipher, iv, tag, data }（scrypt + AES-256-GCM）
 * 不加口令时文件里是明文密码和私钥，拿到文件就能登录，注意保管。
 */

export { TRANSFER_FORMAT } from './connTransfer/types'
export { exportConnectionsToFile } from './connTransfer/export'
export {
  applyImport,
  inspectImportFile,
  previewImport,
  setSerialPortLister
} from './connTransfer/import'
