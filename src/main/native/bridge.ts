import { getNative } from './loader'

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

