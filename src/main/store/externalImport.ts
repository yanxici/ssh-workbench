/**
 * 外部 SSH 客户端配置导入门面：聚合公共工具、各来源解析器与批次预览/入库服务。
 */
export {
  decodeTextAuto,
  type ParsedExternalBatch,
  type ParsedExternalConnection
} from './externalImport/common'
export {
  defaultSshConfigPath,
  fileExists,
  parseSshConfig
} from './externalImport/sshConfigParser'
export {
  parseFinalShellFile,
  parseMobaXterm,
  parseSecureCrtFile,
  parseXshellFile
} from './externalImport/clientParsers'
export {
  applyExternalImport,
  previewExternalImport,
  scanConfigFiles
} from './externalImport/batchService'
