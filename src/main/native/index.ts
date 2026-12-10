/**
 * 原生优先 + 纯 JS 回退的统一入口。
 *
 * 默认策略按实测收益分流：
 *   - LogIndex / ZIP / walk / 大块日志 / 网段扫描：原生优先；
 *   - 编码与行级 Diff：默认 JS（napi 边界的拷贝税让 Rust 更慢），
 *     仅 `PORTIX_NATIVE_FORCE_ALL=1` 时走原生，供等价性对拍。
 * 调用点不关心 `.node` 是否存在，也不关心 `PORTIX_NATIVE=0`。
 */

export { nativeEnabled, nativeForceAll, nativeStatus, resetNativeForTests } from './loader'
export type { ZipEntry } from '../util/zip'
export { nativeRoute } from './bridge'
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
  tftpDataPacketNative,
  tftpErrorPacketNative,
  tftpOackPacketNative,
  tftpParseRrqNative
} from './netAndSerial'
export { listLocalShells, openNativePty } from './pty'
