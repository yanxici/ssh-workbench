/**
 * 原生优先 + 纯 JS 回退的统一入口。
 *
 * 默认策略按实测收益分流：
 *   - LogIndex / ZIP / walk / 大块日志 / 网段扫描：原生优先；
 *   - 编码与行级 Diff：纯 JS（napi 边界的拷贝税让 Rust 更慢）。
 * 调用点不关心 `.node` 是否存在，也不关心 `PORTIX_NATIVE=0`。
 */

export { nativeEnabled, nativeStatus, resetNativeForTests } from './loader'
export type { ZipEntry } from '../util/zip'
export {
  createStreamDecoder,
  decodeStreamStart,
  detectTextEncoding,
  encodeText,
  gbPendingBlockNative,
  gbPendingBytesNative,
  jsSearchLiteral,
  lineDiff,
  matchRules,
  searchLiteral,
  searchRegex,
  type SearchHits
} from './text'
export { createGzipDecoder, type GzipDecoder } from './gzip'
export {
  JsLogIndex,
  createLogIndex,
  createZip,
  formatTextLogNative,
  stripAnsiNative,
  walkSummary,
  zipEntryName,
  type LogIndexHandle,
  type WalkSummary
} from './filesAndLog'
export {
  createNetScanTask,
  createSerialWatcherNative,
  createZmodemSessionNative,
  listSerialPortsNative,
  openSerialPortNative,
  tftpClampBlockSizeNative,
  tftpClampWindowSizeNative,
  tftpDataPacketNative,
  tftpErrorPacketNative,
  tftpOackPacketNative,
  tftpParseRrqNative
} from './netAndSerial'
export { listLocalShells, openNativePty } from './pty'

