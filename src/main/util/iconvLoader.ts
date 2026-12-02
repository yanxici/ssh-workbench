/**
 * iconv-lite 懒加载入口。
 *
 * 只有打开非 UTF-8 远程文本（GB18030）或非 UTF-8 串口会话时才会用到转码表，
 * 不必在应用冷启动时把全部编码映射加载进主进程内存。
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'

type IconvModule = typeof import('iconv-lite')

let cached: IconvModule | null = null

export function loadIconv(): IconvModule {
  if (cached) return cached
  const req = createRequire(typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json'))
  const name = 'iconv-lite'
  cached = req(name) as IconvModule
  return cached
}
