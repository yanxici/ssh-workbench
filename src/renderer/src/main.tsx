import ReactDOM from 'react-dom/client'
import { App } from './App'
import { installCanvasFontShim } from './lib/canvasFont'
import { prefetchStartupData } from './app/useStartupSync'
import './styles/index.css'
/*
 * xterm.css 不在这里引入：它只服务已打开的终端 / 日志回放，
 * 已随 TerminalView 与 useLogPlayer 的懒加载 chunk 走。
 * Vite 的 __vitePreload 会等对应 CSS 加载完才 resolve 动态 import，
 * 终端首次挂载时不会出现无样式闪烁，欢迎页首绘也不再被它阻塞。
 */

/*
 * 必须在任何 canvas 绘制之前打上字体串补丁：
 * WebGL 终端（@xterm/addon-webgl）拼字体串时会多出一个前导空格，
 * Chromium 的 canvas font 解析器不 trim，整串被判非法而静默退回
 * 10px sans-serif —— 表现就是「字被画小、笔画变细、字距看着变宽」。
 * 详见 lib/canvasFont.ts 的注释。
 */
installCanvasFontShim()

/*
 * 首屏关键三路 IPC 与 React 首次挂载并行发出，
 * 省掉等待首次 render + commit + useEffect 的空转延迟；
 * 模块级幂等守卫确保 useStartupSync 挂载时不重复发请求。
 */
prefetchStartupData()

/**
 * 刻意不启用 StrictMode：
 * 其在开发模式下会对 effect 双调用，xterm 这类命令式 DOM 组件的
 * 创建/销毁会被执行两遍，容易出现重复实例与尺寸计算异常。
 */
ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(<App />)
