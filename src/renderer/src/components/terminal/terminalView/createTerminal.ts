import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { resolveDark, useSettingsStore } from '@/stores/settingsStore'
import { getXtermTheme } from '@/theme/colorThemes'

export interface CreatedTerminal {
  term: Terminal
  fit: FitAddon
  search: SearchAddon
}

/**
 * 按当前设置创建 xterm 实例，装好 Fit / Search / WebLinks 插件并挂到容器上。
 * WebGL 渲染器不在这里装：它按需动态加载、后台标签还要释放，见 useTerminalSettings。
 */
export function createTerminal(el: HTMLElement): CreatedTerminal {
  const { settings } = useSettingsStore.getState()
  const term = new Terminal({
    fontFamily: settings.terminal.fontFamily,
    fontSize: settings.terminal.fontSize,
    lineHeight: settings.terminal.lineHeight,
    cursorStyle: settings.terminal.cursorStyle,
    cursorBlink: settings.terminal.cursorBlink,
    scrollback: settings.terminal.scrollback,
    theme: getXtermTheme(settings.colorTheme, resolveDark(settings.theme)),
    allowProposedApi: true,
    macOptionIsMeta: true
  })
  const fit = new FitAddon()
  const search = new SearchAddon()
  term.loadAddon(fit)
  term.loadAddon(search)
  /*
   * 必须自己给 linkHandler。
   *
   * 无参默认处理器是 `const t = window.open(); ...; t.location.href = uri` ——
   * 先开空白窗再改地址，Electron 的 setWindowOpenHandler 收到的是
   * about:blank，被 isWebUrl() 判否后 deny，window.open() 返回 null，
   * 于是终端里所有链接点击都是死的（只在控制台留一句警告）。
   * 直接把真实 URL 交出去，主进程才能校验并 shell.openExternal。
   */
  term.loadAddon(
    new WebLinksAddon((_event, uri) => {
      try {
        const parsed = new URL(uri)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          window.open(parsed.href, '_blank', 'noopener,noreferrer')
        }
      } catch {
        /* 非法 URL 直接忽略 */
      }
    })
  )
  term.open(el)
  return { term, fit, search }
}
