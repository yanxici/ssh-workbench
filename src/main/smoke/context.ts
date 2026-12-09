import { app, BrowserWindow } from 'electron'
import { existsSync, promises as fs, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pickIconPath } from '../window/icon'
import { getAppliedAppUserModelId } from '../window/appUserModelId'

export interface ShotResult {
  shot: string
  bytes: number
}

export interface SmokeContext {
  win: BrowserWindow
  shoot: (name: string) => Promise<ShotResult>
  settle: (ms: number) => Promise<void>
  pressKey: (keyCode: string, modifiers?: Array<'control' | 'shift'>) => void
  clickActivity: (label: string) => Promise<Record<string, unknown>>
}

export function reportSmoke(status: string, extra: Record<string, unknown> = {}): void {
  const payload = JSON.stringify({ status, at: Date.now(), ...extra }, null, 2)
  try {
    writeFileSync(join(app.getPath('userData'), 'smoke-result.json'), payload)
  } catch {
    /* ignore */
  }
  try {
    writeFileSync(join(process.cwd(), 'smoke-result.json'), payload)
  } catch {
    /* ignore */
  }
}

export function createSmokeContext(win: BrowserWindow): SmokeContext {
  /** 截图落盘，返回路径与字节数。
   *  关掉带 backdrop-blur 的浮层后，合成器会残留一帧带模糊的旧画面，
   *  capturePage 就会拿到整体发虚的图（PNG 体积也会明显变小）。
   *  invalidate() 强制重绘一帧，连续拍两次取后一张。 */
  const shoot = async (name: string): Promise<ShotResult> => {
    win.webContents.invalidate()
    await new Promise((r) => setTimeout(r, 160))
    await win.webContents.capturePage()
    await new Promise((r) => setTimeout(r, 80))
    const image = await win.webContents.capturePage()
    const png = image.toPNG()
    const out = join(app.getPath('userData'), name)
    await fs.writeFile(out, png)
    return { shot: out, bytes: png.length }
  }

  /** 等渲染层稳定若干毫秒（浮层动画约 120ms，留足裕量） */
  const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

  /** 注入一次组合键（走真实输入管线，因此会经过全局 capture 监听） */
  const pressKey = (keyCode: string, modifiers: Array<'control' | 'shift'> = []): void => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    win.webContents.sendInputEvent({ type: 'char', keyCode, modifiers })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }

  /*
   * 活动栏切换断言：这是新版外壳的核心交互。
   * 点某个主视图切换到该面板；再点一次同一项应收起侧栏。
   * 用真实 click() 走 React 事件，不直接改 store —— 要测的是接线正确。
   *
   * 注意：常用命令已经不在侧栏里了（m03213 起移到窗口右侧常驻命令栏），
   * 所以这里只剩 5 个视图，命令栏的开合用活动栏底部的独立开关验。
   */
  const clickActivity = async (label: string): Promise<Record<string, unknown>> => {
    return (await win.webContents.executeJavaScript(`
      (() => {
        const btn = document.querySelector('nav[aria-label="活动栏"] button[aria-label="${label}"]')
        if (!btn) return { found: false }
        btn.click()
        return { found: true }
      })()
    `)) as Record<string, unknown>
  }

  return { win, shoot, settle, pressKey, clickActivity }
}

/*
 * 窗口图标探针。
 *
 * 图标加载失败在 Electron 里是静默的：路径写错不会抛错，只会安静地退回默认
 * 白图标（Win11 浅色任务栏上几乎看不见）。所以这里断言四件事 ——
 *   1. pickIconPath() 能解析出路径（iconPath 非空）
 *   2. 该文件确实存在且非空（iconBytes > 0）
 *   3. 打包版里能读到 extraResources 拷出来的那份（fromResources）
 *   4. **图标文件里真的有小尺寸**（icoSizes 含 16/24/32）
 *
 * 第 4 条是这次「任务栏仍发白」的根因断言。之前只给 build/icon.png，
 * electron-builder 转出的 ico 里只有一条 256×256 PNG 记录，任务栏要 24/32px
 * 时只能让 GDI 缩 256 的图，白边把绿色糊掉 —— 光看路径存在是查不出来的。
 */
export function collectIconProbe(): Record<string, unknown> {
  const iconPath = pickIconPath()
  const icoSizes: number[] = []
  if (iconPath && iconPath.endsWith('.ico')) {
    const head = readFileSync(iconPath).subarray(0, 6 + 16 * 32)
    const count = head.length >= 6 ? head.readUInt16LE(4) : 0
    for (let i = 0; i < count && 6 + i * 16 < head.length; i++) {
      const o = 6 + i * 16
      const w = head[o] === 0 ? 256 : head[o]
      icoSizes.push(w)
    }
  }
  return {
    iconPath: iconPath ?? null,
    iconBytes: iconPath && existsSync(iconPath) ? statSync(iconPath).size : 0,
    fromResources: iconPath ? iconPath.startsWith(process.resourcesPath ?? '\u0000') : false,
    icoSizes,
    smallSizesOk: [16, 24, 32].every((n) => icoSizes.includes(n)),
    packaged: app.isPackaged,
    appUserModelId: getAppliedAppUserModelId()
  }
}
