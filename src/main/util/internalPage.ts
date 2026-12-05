/**
 * 主窗口「自己那一页」的判定。
 *
 * 两处需要同一个判据，所以抽出来：
 *   1. index.ts 的 will-navigate / will-redirect —— 拦「把本窗口导航到别处」；
 *   2. ipc/handle.ts 的 senderFrame —— 拦「从别处的页面调 IPC」。
 *
 * 为什么不在这里自己猜页面路径（app.getAppPath() + 'out/renderer/index.html'）：
 * 那样猜错一次就等于把全部 IPC 拒掉，而「猜错」并不罕见——脚本直接
 * `electron scripts/e2e-group.cjs` 起应用时，app 路径是 scripts/ 而不是仓库根，
 * 拼出来的 file:// 与窗口真实加载的 URL 不是同一个。所以改成由 index.ts 在
 * 真正决定加载地址的那一刻把它登记进来，这里只负责比对。
 *
 * 登记之前的调用一律按「不是自己那一页」处理（IPC 只会在页面加载后发生，
 * 真到了这条路径说明窗口创建流程被改坏了，宁可真失败也不静默放行）。
 */
import { isWebUrl } from './urlGuard'

/** 当前可信的页面地址（由 index.ts 在加载前登记） */
let trustedHref = ''

/** 去掉 hash / query 后的小写化 href（Windows 盘符大小写两侧不一致是常态） */
function normalize(href: string): string {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return ''
  }
  url.hash = ''
  url.search = ''
  const out = url.href
  return process.platform === 'win32' ? out.toLowerCase() : out
}

/**
 * 登记主窗口的页面地址。index.ts 在 loadURL / loadFile 之前调用。
 * 传进来的就是即将加载的那个 URL（开发态是 dev server，生产态是 file://）。
 */
export function registerInternalPageUrl(href: string): void {
  trustedHref = normalize(href)
}

/**
 * 是否是主窗口自己的页面。
 *
 * 只认「协议 + origin + 路径」，不认字符串前缀：`file:///.../index.html.evil`
 * 这种前缀相同的地址必须被否掉。hash / query 不参与比较（同页内跳转不换文档）。
 * dev server 端口每次启动都可能变，所以开发态按 origin 比而不是整串比。
 */
export function isInternalPageUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw === '') return false
  if (trustedHref === '') return false
  const target = normalize(raw)
  if (target === '') return false
  if (target === trustedHref) return true
  /* 开发态：同一个 dev server 的不同路由都算自己那一页 */
  if (!isWebUrl(target)) return false
  try {
    return new URL(target).origin === new URL(trustedHref).origin
  } catch {
    return false
  }
}

/**
 * IPC 调用方是否可信（主框架 = 主窗口自己那一页）。
 *
 * 为什么一定要查：handle() 拿到的是 invoke 事件，主进程默认不区分「哪个页面调的」。
 * 只要窗口被导航到任意一个外部页面（或将来某处嵌了远端 iframe），那个页面
 * 就在同一个 webContents 里，preload 照样注入，于是它能调全部 171 个通道。
 * will-navigate 拦的是「导航」这条路，这一层拦的是「就算漏了也调不动」。
 *
 * 判据只认主框架自己的 URL：子框架的 senderFrame.url 与页面不同，会被否掉。
 * 现在没有任何 iframe 需要 IPC，真要加就从这里放开，别默默放宽。
 */
export function isTrustedIpcFrame(event: { senderFrame?: { url?: string } | null }): boolean {
  const frame = event.senderFrame
  if (!frame) return false
  return isInternalPageUrl(frame.url)
}