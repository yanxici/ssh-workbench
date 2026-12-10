import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      // electron-vite 5 默认 minify: false，显式启用 esbuild 压缩以减小产物体积与 V8 解析耗时
      minify: 'esbuild'
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  preload: {
    // sandbox: true 下禁止外部 require（除 electron 外），移除 externalizeDepsPlugin 确保内联为单文件 CJS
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
      minify: 'esbuild'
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
