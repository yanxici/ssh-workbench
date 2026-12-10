import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

// Windows 下若 shell 传入小写盘符 cwd（如 d:\...），Vitest 5 内部会把 root 归一化为大写 D:/，
// 两者不一致会导致套件查找失败；这里统一大写盘符根路径以消除环境敏感性
const ROOT = resolve(__dirname).replace(/^[a-z]:/, (m) => m.toUpperCase())

export default defineConfig({
  root: ROOT,
  resolve: {
    alias: {
      '@': resolve(ROOT, 'src/renderer/src'),
      '@shared': resolve(ROOT, 'src/shared')
    }
  },
  // 与 electron.vite.config.ts 保持一致，避免引用渲染层模块时出现未定义常量
  define: {
    __ZM_TEST__: false
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts']
  }
})
