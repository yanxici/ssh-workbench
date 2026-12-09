import { getNative, nativeForceAll } from './loader'

export function withNative<T>(
  run: (native: NonNullable<ReturnType<typeof getNative>>) => T,
  fallback: () => T
): T {
  const native = getNative()
  if (native) {
    try {
      return run(native)
    } catch {
      /* 运行时错误（坏参数、编码不支持等）继续走 JS，保证行为不中断 */
    }
  }
  return fallback()
}

/** 仅显式 FORCE_ALL 时返回原生模块，避免默认热路径退化。 */
export function experimentalNative(): NonNullable<ReturnType<typeof getNative>> | null {
  if (!nativeForceAll()) return null
  return getNative()
}

export function withExperimentalNative<T>(
  run: (native: NonNullable<ReturnType<typeof getNative>>) => T,
  fallback: () => T
): T {
  const native = experimentalNative()
  if (native) {
    try {
      return run(native)
    } catch {
      /* 显式强制原生时仍保留回退，避免坏参数打断业务 */
    }
  }
  return fallback()
}

/** 验证脚本用：确认默认模式确实没有把编码/Diff 路由到原生。 */
export function nativeRoute(): 'native' | 'js' {
  return experimentalNative() ? 'native' : 'js'
}
