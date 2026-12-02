import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      // 显式启用 esbuild 压缩以减小主进程产物体积与 V8 解析耗时
      minify: 'esbuild'
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      minify: 'esbuild'
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    build: {
      minify: 'esbuild',
      // 保留 CSS token 原始时长写法（120ms/180ms/240ms），避免 esbuild CSS 压缩改写为 .12s 触发 verify-design-tokens 字符串断言
      cssMinify: false
    },
    resolve: {
      alias: {
        '@': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    // 仅在显式设置 ZM_TEST=1 的无头验证构建里打开测试钩子，正常构建不注入。
    define: {
      __ZM_TEST__: JSON.stringify(process.env.ZM_TEST === '1')
    },
    plugins: [react()]
  }
})
