/**
 * ShellFS 路径安全与引号辅助。
 *
 * 所有进入远端 POSIX shell 的路径都必须经 shQuote 包裹，删除前必须经
 * assertSafeRemovePath 硬校验，下载到本地前必须经 safeRelativeSegments 归一化。
 */

/**
 * 把任意字符串包进 POSIX 单引号，内部单引号按 ''' 续接。
 *
 * Review Focus #2：远端路径来自用户输入与远端 ls 输出，任何没被引号包住的
 * 空格、分号、反引号、$( ) 都是注入面。这里不做「看起来安全就不加引号」的优化。
 */
export function shQuote(s: string): string {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

/**
 * 删除路径硬校验：空串 / 根 / . / .. / 家目录缩写一律拒绝。
 *
 * 返回归一化后的路径（去尾部斜杠）。校验必须发生在 exec 之前，
 * 否则一次误判就是「rm -rf /」。
 */
export function assertSafeRemovePath(p: string): string {
  const raw = String(p ?? '').trim()
  if (!raw) throw new Error('拒绝删除：路径为空')
  if (raw.startsWith('~')) throw new Error('拒绝删除：不接受家目录缩写路径 ' + raw)
  const stripped = raw.replace(/\/+$/, '')
  if (!stripped) throw new Error('拒绝删除：不接受根目录')
  for (const seg of stripped.split('/')) {
    if (seg === '.' || seg === '..') {
      throw new Error('拒绝删除：路径里含相对段 ' + raw)
    }
  }
  return stripped
}

/** 展示用目录：折叠尾部斜杠，根目录保持 '/'。 */
export function normalizeDisplayDir(dir: string): string {
  const t = String(dir ?? '').trim()
  if (!t) return '/'
  const collapsed = t.replace(/\/+$/, '')
  return collapsed === '' ? '/' : collapsed
}

/** 命令用目录：非根目录补一层尾部斜杠，避免软链目录只打印自身。 */
export function commandDir(dir: string): string {
  const base = normalizeDisplayDir(dir)
  return base === '/' ? '/' : base + '/'
}

/**
 * 把远端相对路径拆成本地合法、且绝不会逃出下载根目录的路径段。
 *
 * P0：远端文件名是**攻击者可控输入**。Linux 允许文件名里带反斜杠，
 * 一个叫 `..\..\Startup\evil.bat` 的远端文件经 walkRemote 变成 rel，
 * 再被 `join(localDir, ...rel.split('/'))` 拼开后，Windows 上反斜杠又是分隔符，
 * 于是 mkdir -p + rename 直接写到 localDir 外面去（下载目录 -> 启动项）。
 *
 * 所以这里按 / 与 \\ 双重切分，丢掉 . / .. / 空段，
 * 并把 Windows 非法字符、结尾点与空格、设备保留名一并归一化。
 */
export function safeRelativeSegments(rel: string): string[] {
  return String(rel ?? '')
    .split(/[\\/]+/)
    .map((seg) => {
      // 控制字符必须一起换掉：远端文件名里带 \n \t 会把 ls 输出行拼错
      // eslint-disable-next-line no-control-regex
      let s = seg.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '')
      if (!s || s === '.' || s === '..') s = '_'
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) s = '_' + s
      return s
    })
    .filter(Boolean)
}

export function joinRemote(dir: string, name: string): string {
  const base = normalizeDisplayDir(dir)
  return base === '/' ? '/' + name : base + '/' + name
}
