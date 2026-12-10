/**
 * 远端 POSIX 路径 → 界面 / 终端的纯辅助（单一来源）。
 *
 * 原先散在已下线的会话文件树（sessionFileTree/treeHelpers）、侧栏面包屑
 * （fileExplorer/explorerHelpers.buildCrumbs）与固件面板（firmwareStore.shellQuotePath）
 * 三处各写一份，改一处转义规则就要同步改三处，漏一处就是注入口。
 * 不依赖 React / store，供组件、store 与单测直接引用。
 */

/** 由路径推导各级祖先目录链：/home/share → ['/home', '/home/share']（多余斜杠被归一） */
export function expandChain(path: string): string[] {
  const parts = path.split('/').filter(Boolean)
  const chain: string[] = []
  let current = ''
  for (const p of parts) {
    current = `${current}/${p}`
    chain.push(current)
  }
  return chain
}

/** 单引号转义，供 shell 安全使用：a'b → 'a'\''b' */
export function shellQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`
}

/**
 * 路径含控制字符（如 ^C、回车、ESC）时不能发给终端：
 * 这些字符会先被终端行规程 / readline 解释，单引号挡不住，恶意文件名可借此执行命令
 */
export function isUnsafeForTerminal(p: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x1f\x7f]/.test(p)
}
