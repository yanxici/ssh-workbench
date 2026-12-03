import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { NativeModule } from './types'

/**
 * `.node` 原生核心的懒加载入口。
 *
 * 三条纪律与 ssh2Loader / serialLoader 一致：
 * 1. 非字面量模块名 + createRequire，避免打包器把 .node 提升到入口顶层；
 * 2. 只在第一次真正调用原生能力时加载，`src/main/index.ts` 启动路径不 import 它；
 * 3. 加载失败只记一行日志并回退纯 JS，绝不让主进程起不来。
 *
 * `PORTIX_NATIVE=0` 用于同机 A/B 与等价性验证，强制走纯 JS。
 */

let cached: NativeModule | null = null
let failed = false
let failureReason: string | null = null

function binaryName(): string {
  const platform = process.platform
  const arch = process.arch
  return `portix-native.${platform}-${arch}.node`
}

function candidatePaths(): string[] {
  const name = binaryName()
  const out: string[] = []
  const explicit = process.env.PORTIX_NATIVE_BIN
  /*
   * 显式路径是「只认这一个」：验证脚本用它在不搬动正常产物的前提下
   * 模拟损坏/缺失的 .node，确认加载失败确实回退纯 JS。
   */
  if (explicit) return [explicit]

  /*
   * 打包后：asisUnpack 的落点是 resources/app.asar.unpacked/native/bin。
   * 这里不 import electron，避免 loader 被静态测试打包时牵扯 Electron。
   */
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (typeof resources === 'string') {
    out.push(join(resources, 'app.asar.unpacked', 'native', 'bin', name))
    out.push(join(resources, 'native', 'bin', name))
  }

  out.push(join(process.cwd(), 'native', 'bin', name))
  if (typeof __dirname === 'string') {
    out.push(join(__dirname, '..', '..', 'native', 'bin', name))
    out.push(join(__dirname, '..', '..', '..', 'native', 'bin', name))
  }
  return [...new Set(out)]
}

function runtimeRequire(): NodeRequire {
  const anchor =
    typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json')
  return createRequire(anchor)
}

export function nativeEnabled(): boolean {
  return process.env.PORTIX_NATIVE !== '0'
}

/**
 * 仅用于等价性验证的强制原生开关。
 *
 * 编码与行级 Diff 在同机 A/B 中慢于 V8，默认不再无条件走 Rust；
 * 保留 Rust 实现并用这个开关跑完整对拍，未来零拷贝流式架构可复用。
 */
export function nativeForceAll(): boolean {
  return process.env.PORTIX_NATIVE_FORCE_ALL === '1'
}

export function getNative(): NativeModule | null {
  if (!nativeEnabled() || failed) return null
  if (cached) return cached

  const requireFromHere = runtimeRequire()
  let lastError: unknown = null
  for (const candidate of candidatePaths()) {
    try {
      // 变量形式：打包器无法静态解析，保持运行时时序加载
      cached = requireFromHere(candidate) as NativeModule
      return cached
    } catch (err) {
      lastError = err
    }
  }

  failed = true
  failureReason =
    lastError instanceof Error
      ? lastError.message
      : lastError === undefined || lastError === null
        ? '未找到 .node'
        : '非 Error 异常'
  console.warn(`[native] Portix 原生核心不可用，回退纯 JS：${failureReason}`)
  return null
}

export interface NativeStatus {
  enabled: boolean
  loaded: boolean
  reason: string | null
}

export function nativeStatus(): NativeStatus {
  return {
    enabled: nativeEnabled(),
    loaded: cached !== null,
    reason: failureReason
  }
}

/** 测试用：清掉缓存，允许同一进程切换 PORTIX_NATIVE 后再加载 */
export function resetNativeForTests(): void {
  cached = null
  failed = false
  failureReason = null
}

