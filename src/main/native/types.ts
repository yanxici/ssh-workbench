/**
 * portix-napi 的运行时形状。
 *
 * 这些类型只描述 JS 侧看到的方法，不参与打包；`.node` 不存在时
 * 所有调用点都走 native/index.ts 的纯 JS 回退。
 */

export interface NativeDetectResult {
  content: string
  encoding: string
}

export interface NativeStreamEncoding {
  encoding: string
  /** 需要跳过的 BOM 字节数 */
  bomLen: number
}

export interface NativeTextDecoderHandle {
  write: (buf: Buffer) => string
  end: () => string
}

export interface NativeGzipDecoderHandle {
  /** 返回本批新解出的明文；压缩流错误 / 超过上限时 reject */
  write: (buf: Buffer) => Promise<Buffer>
  /** 刷出剩余明文并校验 CRC32 / ISIZE */
  finish: () => Promise<Buffer>
  /** 立即释放 Rust 堆上的解码状态 */
  close: () => void
}

export interface NativeSearchHits {
  /** 扁平 UTF-16 区间：[start0, end0, start1, end1, ...] */
  positions: Uint32Array
  truncated: boolean
}

export interface NativeLogIndex {
  readonly lineCount: number
  slice: (startLine: number, endLine: number) => string
  searchLiteral: (query: string, caseSensitive: boolean, limit: number) => NativeSearchHits
  /** 后台线程执行，返回 Promise，不阻塞 Electron 主进程事件循环 */
  searchLiteralAsync: (
    query: string,
    caseSensitive: boolean,
    limit: number
  ) => Promise<NativeSearchHits>
  searchRegex: (pattern: string, caseSensitive: boolean, limit: number) => NativeSearchHits
  /** 立即释放 Rust 堆上的索引数据 */
  close: () => void
}

export interface NativeDiffLine {
  type: string
  text: string
}

export interface NativeZipEntry {
  name: string
  data: Buffer
}

export interface NativeWalkSummary {
  files: number
  bytes: number
  links: number
  truncated: boolean
}

export interface NativeTextLogChunk {
  text: string
  atLineStart: boolean
}

export interface NativeScanHost {
  ip: string
  openPorts: number[]
  latencyMs?: number
}

export interface NativeScanProgress {
  scanned: number
  total: number
  found: NativeScanHost[]
  done: boolean
}

export interface NativeNetScanTask {
  start: (hosts: string[], ports: number[], timeoutMs: number, concurrency: number) => void
  progress: () => NativeScanProgress
  cancel: () => void
}

export interface NativeSerialPortMeta {
  path: string
  manufacturer?: string
  serialNumber?: string
  pnpId?: string
  locationId?: string
  productId?: string
  vendorId?: string
}

export interface NativeSerialConfig {
  path: string
  baudRate: number
  dataBits: number
  stopBits: number
  parity: string
  flowControl: string
}

export interface NativeSerialEvent {
  kind: 'data' | 'error' | 'closed'
  data?: Buffer
  error?: string
}

export interface NativeSerialPortHandle {
  write: (bytes: Buffer) => void
  setSignals: (dtr?: boolean | null, rts?: boolean | null) => void
  setBreak: (active: boolean) => void
  setBaudRate: (baudRate: number) => number
  close: () => void
}

export interface NativeSerialWatcher {
  start: (onChange: (ports: NativeSerialPortMeta[]) => void) => void
  stop: () => void
}

export interface NativeZmodemFileInfo {
  name: string
  size?: number
  mtime?: number
  mode?: number
}

export interface NativeZmodemEvent {
  kind: 'offer' | 'file_completed' | 'session_completed' | 'aborted' | 'error'
  file?: NativeZmodemFileInfo
  message?: string
}

export interface NativeZmodemFileChunk {
  offset: number
  data: Buffer
}

export interface NativeZmodemReadRequest {
  offset: number
  maxLen: number
}

export interface NativeZmodemPumpResult {
  passthrough: Buffer
  toServer: Buffer
  fileWrites: NativeZmodemFileChunk[]
  events: NativeZmodemEvent[]
  readRequest?: NativeZmodemReadRequest | null
  direction?: 'send' | 'receive' | null
  active: boolean
  done: boolean
  error?: string | null
}

export interface NativeGbPendingResult {
  pending: number | null
  states: Buffer
}

export interface NativeTftpOption {
  key: string
  value: string
}

export interface NativeLocalShell {
  id: string
  kind: string
  label: string
  path: string
  args: string[]
}

export interface NativePtyOptions {
  program: string
  args?: string[]
  cwd?: string
  cols?: number
  rows?: number
}

export interface NativePtyHandle {
  write: (bytes: Buffer) => void
  resize: (cols: number, rows: number) => void
  close: () => void
}

export interface NativePtyConstructor {
  open: (
    options: NativePtyOptions,
    onData: (chunk: Buffer) => void,
    onExit?: (exitCode: number | null) => void
  ) => NativePtyHandle
}

export interface NativeTftpRrq {
  filename: string
  mode: string
  options: NativeTftpOption[]
}

/**
 * 全部协议机方法（含 flushPending）均同步运行在调用线程上，不走 libuv 线程池：zmodem2 的
 * SUBPACKET_MAX_SIZE 固定 1024 字节，20MB 传输会产生两万个 1KB 子包，
 * 每包 feed/submitFile/fileWritten 三次跨线程往返直接把吞吐砍半
 * （实测 20MB 从 4.3s 回落到 1.8s）。这里的热路径只有 CRC32 与 memcpy，
 * 微秒级，不存在阻塞主线程的问题；真正需要线程池的是 gzip 解压，
 * 那部分仍走 GzipDecoderHandle 的 AsyncTask。
 */
export interface NativeZmodemSessionHandle {
  feed: (bytes: Buffer) => NativeZmodemPumpResult
  flushPending: () => Buffer
  acceptReceive: (offset: number) => NativeZmodemPumpResult
  skipReceive: () => NativeZmodemPumpResult
  startSend: (files: NativeZmodemFileInfo[]) => NativeZmodemPumpResult
  submitFile: (bytes: Buffer) => NativeZmodemPumpResult
  fileWritten: (bytes: number) => NativeZmodemPumpResult
  abort: () => NativeZmodemPumpResult
  timeout: () => NativeZmodemPumpResult
  close: () => void
}

export interface NativeModule {
  encodingDetect: (buf: Buffer) => NativeDetectResult
  encodingEncode: (content: string, encoding: string) => Buffer
  encodingStreamEncoding: (first: Buffer) => NativeStreamEncoding
  TextDecoderHandle: new (encoding: string) => NativeTextDecoderHandle
  GzipDecoderHandle: new (maxOutputBytes: number) => NativeGzipDecoderHandle
  lineDiff: (oldText: string, newText: string) => NativeDiffLine[]
  lineDiffJson: (oldText: string, newText: string) => string
  LogIndex: new (data: Buffer) => NativeLogIndex
  searchLiteral: (
    text: string,
    query: string,
    caseSensitive: boolean,
    limit: number
  ) => NativeSearchHits
  searchRegex: (
    text: string,
    pattern: string,
    caseSensitive: boolean,
    limit: number
  ) => NativeSearchHits
  matchRules: (
    text: string,
    patterns: string[],
    caseSensitive: boolean,
    limitPerRule: number
  ) => Uint32Array
  zipEntryName: (raw: string) => string
  createZip: (entries: NativeZipEntry[], nowMs: number) => Buffer
  walkSummary: (root: string, limit: number) => Promise<NativeWalkSummary>
  stripAnsi: (text: string) => string
  formatTextLog: (
    data: string,
    isInput: boolean,
    withTimestamp: boolean,
    atLineStart: boolean,
    clock: string
  ) => NativeTextLogChunk
  NetScanTask: new () => NativeNetScanTask
  serialListPorts: () => Promise<NativeSerialPortMeta[]>
  serialOpen: (
    config: NativeSerialConfig,
    callback: (event: NativeSerialEvent) => void
  ) => Promise<NativeSerialPortHandle>
  NativeSerialWatcher: new () => NativeSerialWatcher
  NativeZmodemSession: new () => NativeZmodemSessionHandle
  gbPendingBytes?: (buf: Buffer, begin: number) => NativeGbPendingResult
  gbPendingBlock?: (states: Buffer, block: Buffer) => NativeGbPendingResult
  tftpParseRrq?: (payload: Buffer) => NativeTftpRrq | null
  tftpClampBlockSize?: (raw?: string | null) => number
  tftpErrorPacket?: (code: number, message: string) => Buffer
  tftpDataPacket?: (block: number, payload: Buffer) => Buffer
  tftpOackPacket?: (options: NativeTftpOption[]) => Buffer
  listLocalShells?: () => NativeLocalShell[]
  NativePty?: NativePtyConstructor
}

