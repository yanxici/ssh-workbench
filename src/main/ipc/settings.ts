import { promises as fs } from 'node:fs'
import { app, clipboard } from 'electron'
import { IPC } from '@shared/ipc'
import type { HighlightRule } from '@shared/types'
import { showOpenDialog, showSaveDialog } from '../windowRef'
import { dialogDefaultPath, rememberDialogPick } from '../util/dialogDirs'
import { handle } from './handle'
import { dataDir } from '../store/jsonStore'
import { deleteKnownHost, getKnownHost, listKnownHosts, refreshKnownHost } from '../store/repository'
import { getSettings, updateSettings } from '../app/settingsService'
import { probeHostFingerprint } from '../ssh/connectConfig'

/** 导入规则文件体积上限：1MB 足以覆盖数千条正则，避免误选大文件卡住主进程 */
const MAX_HIGHLIGHT_IMPORT_BYTES = 1024 * 1024

/** 应用设置 / 数据目录 / 已知主机指纹 / 剪贴板 */
export function registerSettingsIpc(): void {
  handle(IPC.SETTINGS_GET, () => getSettings())
  /*
   * 只做转发：落盘 + 「更新偏好立刻生效」的副作用统一收在
   * app/settingsService.ts，传输层不再承载域逻辑。
   */
  handle(IPC.SETTINGS_SET, (patch: Parameters<typeof updateSettings>[0]) =>
    updateSettings(patch)
  )
  handle(IPC.STORE_PATHS, () => ({
    dataDir: dataDir(),
    userData: app.getPath('userData')
  }))

  /* ---------------- 输出高亮规则导入导出 ---------------- */
  handle(IPC.HIGHLIGHT_EXPORT, async (rules: HighlightRule[]) => {
    const stamp = new Date().toISOString().slice(0, 10)
    const res = await showSaveDialog({
      title: '导出输出高亮规则',
      defaultPath: dialogDefaultPath('file', `portix-highlight-rules-${stamp}.json`),
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return { canceled: true, count: 0 }
    rememberDialogPick('file', res.filePath, false)
    await fs.writeFile(
      res.filePath,
      JSON.stringify({ version: 1, exportedAt: Date.now(), rules }, null, 2),
      'utf-8'
    )
    return { canceled: false, path: res.filePath, count: rules.length }
  })

  handle(IPC.HIGHLIGHT_IMPORT, async () => {
    const res = await showOpenDialog({
      title: '导入输出高亮规则',
      defaultPath: dialogDefaultPath('file'),
      filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (res.canceled || res.filePaths.length === 0) return { canceled: true }
    const filePath = res.filePaths[0]
    rememberDialogPick('file', filePath, false)
    const stat = await fs.stat(filePath)
    if (stat.size > MAX_HIGHLIGHT_IMPORT_BYTES) {
      throw new Error('文件超过 1MB，请确认是否为输出高亮规则 JSON 文件')
    }
    const raw = await fs.readFile(filePath, 'utf-8')
    let data: unknown
    try {
      data = JSON.parse(raw)
    } catch {
      throw new Error('JSON 解析失败，请检查文件内容是否完整')
    }
    return { canceled: false, data, path: filePath }
  })

  /* ---------------- 已知主机指纹 ---------------- */
  handle(IPC.KNOWN_HOSTS_LIST, () => listKnownHosts())
  handle(IPC.KNOWN_HOSTS_DELETE, (key: string) => deleteKnownHost(key))

  // 探测设备「现在」的主机指纹：只握手、不认证、不写库。
  // 用户看到的对比是「记录里的旧值 vs 现场的新值」，所以不能走会拒绝握手的校验流程。
  handle(IPC.KNOWN_HOSTS_PROBE, async (host: string, port: number) => {
    const fingerprint = await probeHostFingerprint(host, port)
    return { host, port, fingerprint }
  })

  /*
   * 更新指纹：缺省现场探测一次再写入，也允许直接带上用户确认过的值。
   *
   * 这里刻意不是「给了就写」。旧实现只校验 SHA256: 前缀，于是这个通道本身
   * 就是一条「把任意指纹改成任意值」的路径：任何能发 IPC 的代码（渲染层被 XSS
   * 拿到、被注入的第三方页面、调试期手滑）都能把已记录的指纹悄悄换掉，
   * strictHostKey 的中间人拦截随即形同虚设 —— 攻击者换掉记录再伪装成那台设备就
   * 通了。所以「覆盖已有记录」必须是一个显式动作：confirm 为 true。
   *
   * 渲染层四处调用点（设置页批量更新、连接编辑器的「更新指纹」/「同步指纹」、
   * 终端里的一键修复）全部发生在用户已经点过键、看过 from → to 对比之后，
   * 因此都显式传 confirm=true；探到同一个值则不需要确认，直接幂等写入。
   */
  handle(
    IPC.KNOWN_HOSTS_REFRESH,
    async (host: string, port: number, fingerprint?: string, confirm?: boolean) => {
      const next = fingerprint?.trim() || (await probeHostFingerprint(host, port))
      if (!next.startsWith('SHA256:')) throw new Error('指纹格式不正确（应形如 SHA256:xxxx）')
      const known = await getKnownHost(host, port)
      if (known && known.fingerprint !== next && confirm !== true) {
        throw new Error(
          `该主机的指纹与记录不一致（记录 ${describeFingerprint(known.fingerprint)}，实际 ${describeFingerprint(next)}）；` +
            '确认是设备重装或换 key 后，请在界面上确认覆盖'
        )
      }
      return refreshKnownHost(host, port, next)
    }
  )

/** 指纹太长，报错里截断显示，否则整段 base64 会把提示挤成两行 */
function describeFingerprint(fp: string): string {
  return fp.length > 24 ? `${fp.slice(0, 24)}…` : fp
}

  /* ---------------- 剪贴板 ---------------- */
  /*
   * Electron 45：clipboard.readText / writeText 改为返回 Promise（对齐 W3C
   * Clipboard API，RFC 0019）。handle() 本身接受 Promise 返回值，所以这里只需让
   * 它自然返回 —— 关键是**不要**把返回值当字符串继续用。
   */
  handle(IPC.CLIP_READ, () => clipboard.readText())
  handle(IPC.CLIP_WRITE, (text: string) => clipboard.writeText(text))
}
