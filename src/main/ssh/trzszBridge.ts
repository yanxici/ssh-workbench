/**
 * trzsz（trz / tsz）文件传输的主进程桥接门面。
 *
 * 为什么放在主进程而不是渲染进程（Tabby / electerm 是放渲染层的）：
 * 1. 主进程同时拥有原始字节流、原生对话框和 fs，三样都在一处；
 * 2. 大文件不再走「base64 编 IPC → 渲染层解码 → 再 base64 回去」的往返；
 * 3. 渲染层本来就不该拿到远端命令输出的原始字节。
 *
 * 实际实现拆分为 protocol.ts（握手识别与跨帧重组）与 session.ts（过滤会话与管理器），
 * 本文件保持原导出面与单例不变。
 */
export {
  keepTrzszTail,
  looksLikeTrzsz,
  looksLikeTrzszFrame,
  looksLikeTrzszMissing,
  reassembleTrzszHandshake,
  stripTrzszHandshake,
  type TrzszBridgeHooks,
  type TrzszReassembly,
  type TrzszState
} from './trzsz/protocol'
import { TrzszManager, TrzszSession } from './trzsz/session'

export { TrzszSession }
export const trzszManager = new TrzszManager()
