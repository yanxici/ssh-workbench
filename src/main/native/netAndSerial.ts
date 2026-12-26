import type { SerialConfig, SerialPortInfo } from '@shared/types'
import { getNative } from './loader'
import { withNative } from './bridge'
import type {
  NativeNetScanTask,
  NativeSerialEvent,
  NativeSerialPortHandle,
  NativeSerialPortMeta,
  NativeSerialWatcher,
  NativeZmodemSessionHandle
} from './types'

/* -------------------------------- tftp -------------------------------- */

export function tftpParseRrqNative(payload: Buffer) {
  return withNative(
    (native) => (typeof native.tftpParseRrq === 'function' ? native.tftpParseRrq(payload) : null),
    () => null
  )
}

export function tftpClampBlockSizeNative(raw: string | undefined): number | null {
  return withNative(
    (native) =>
      typeof native.tftpClampBlockSize === 'function'
        ? native.tftpClampBlockSize(raw)
        : null,
    () => null
  )
}

export function tftpClampWindowSizeNative(raw: string | undefined): number | null {
  return withNative(
    (native) =>
      typeof native.tftpClampWindowSize === 'function'
        ? native.tftpClampWindowSize(raw)
        : null,
    () => null
  )
}

export function tftpErrorPacketNative(code: number, message: string): Buffer | null {
  return withNative(
    (native) =>
      typeof native.tftpErrorPacket === 'function' ? native.tftpErrorPacket(code, message) : null,
    () => null
  )
}

export function tftpDataPacketNative(block: number, payload: Buffer): Buffer | null {
  return withNative(
    (native) =>
      typeof native.tftpDataPacket === 'function'
        ? native.tftpDataPacket(block & 0xffff, payload)
        : null,
    () => null
  )
}

export function tftpOackPacketNative(options: Array<[string, string]>): Buffer | null {
  return withNative(
    (native) =>
      typeof native.tftpOackPacket === 'function'
        ? native.tftpOackPacket(options.map(([key, value]) => ({ key, value })))
        : null,
    () => null
  )
}

/* ------------------------------ net scan ------------------------------ */

export function createNetScanTask(): NativeNetScanTask | null {
  const native = getNative()
  if (!native) return null
  try {
    return new native.NetScanTask()
  } catch {
    return null
  }
}

/* -------------------------------- serial ------------------------------- */

/** 原生不可用或旧版 .node 缺少串口接口时返回 null，让调用方回退 npm serialport。 */
export async function listSerialPortsNative(): Promise<SerialPortInfo[] | null> {
  const native = getNative()
  if (!native || typeof native.serialListPorts !== 'function') return null
  const ports: NativeSerialPortMeta[] = await native.serialListPorts()
  return ports.map((port) => ({
    path: port.path,
    manufacturer: port.manufacturer || undefined,
    serialNumber: port.serialNumber || undefined,
    pnpId: port.pnpId || undefined,
    locationId: port.locationId || undefined,
    productId: port.productId || undefined,
    vendorId: port.vendorId || undefined
  }))
}

/** Rust 核心不支持的参数（1.5 停止位、mark/space 校验）返回 null，由回退实现处理。 */
export function openSerialPortNative(
  config: SerialConfig,
  onEvent: (event: NativeSerialEvent) => void
): Promise<NativeSerialPortHandle> | null {
  const native = getNative()
  if (!native || typeof native.serialOpen !== 'function') return null
  if (config.stopBits === 1.5) return null
  if (config.parity === 'mark' || config.parity === 'space') return null
  return native.serialOpen(
    {
      path: config.path,
      baudRate: config.baudRate,
      dataBits: config.dataBits,
      stopBits: config.stopBits,
      parity: config.parity,
      flowControl: config.flowControl
    },
    onEvent
  )
}

export function createSerialWatcherNative(): NativeSerialWatcher | null {
  const native = getNative()
  if (!native || typeof native.NativeSerialWatcher !== 'function') return null
  try {
    return new native.NativeSerialWatcher()
  } catch {
    return null
  }
}

/** ZMODEM 只有 Rust 实现；原生缺失时返回 null，由调用方给出明确错误。 */
export function createZmodemSessionNative(): NativeZmodemSessionHandle | null {
  const native = getNative()
  if (!native || typeof native.NativeZmodemSession !== 'function') return null
  try {
    return new native.NativeZmodemSession()
  } catch {
    return null
  }
}
