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
      minify: 'esbuild',
      // Electron 的 Chromium 原生支持 modulepreload，不需要往首包里塞 polyfill
      modulePreload: { polyfill: false },
      rollupOptions: {
        output: {
          /*
           * 只把「首屏必然求值」的框架依赖单独成块，让 index chunk 只剩应用外壳。
           * xterm / codemirror / lucide-react 刻意不收：manualChunks 会把命中的模块
           * 提进同一个块，懒加载 chunk 里的依赖一旦被归进首屏必载的 vendor 块，
           * 就等于把它们重新拉回首屏。
           */
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined
            const p = id.replace(/\\/g, '/')
            if (/\/node_modules\/(react|react-dom|scheduler)\//.test(p)) return 'vendor-react'
            if (p.includes('/node_modules/zustand/')) return 'vendor-state'
            return undefined
          }
        }
      }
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
