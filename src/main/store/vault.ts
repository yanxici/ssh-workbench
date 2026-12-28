import { safeStorage } from 'electron'
import { join } from 'node:path'
import { JsonStore, dataDir } from './jsonStore'
import { recordError } from './errorLog'

/**
 * 凭据保险箱：密码 / 私钥口令永远不以明文落盘。
 *
 * 加密由 Electron safeStorage 提供：
 * - Windows：DPAPI（绑定当前用户账户）
 * - macOS：Keychain
 * - Linux：libsecret / kwallet
 *
 * 若系统加密不可用（部分 Linux 环境），降级为「本进程内存态」——
 * 用户当次运行可正常连接，重启后需重新输入，且绝不落盘。
 */

interface StoredSecret {
  /** base64(safeStorage.encryptString(...)) */
  password?: string
  passphrase?: string
  /** SOCKS5 / HTTP 代理密码 */
  proxyPassword?: string
}

export interface PlainSecret {
  password?: string
  passphrase?: string
  proxyPassword?: string
}

export interface SecretSnapshot {
  stored: Record<string, StoredSecret>
  memory: Array<[string, PlainSecret]>
}

const store = new JsonStore<Record<string, StoredSecret>>(
  join(dataDir(), 'secrets.json'),
  () => ({})
)

/** safeStorage 不可用时的内存降级 */
const memoryFallback = new Map<string, PlainSecret>()

/** 是否已暴露过降级告警，避免重复记录同一个告警 */
let vaultDegradedWarned = false

function warnVaultDegraded(): void {
  if (vaultDegradedWarned) return
  vaultDegradedWarned = true
  void recordError({
    level: 'warn',
    source: 'vault',
    title: '凭据加密服务不可用，本次启动降级为内存临时态',
    detail:
      '系统加密服务（Windows DPAPI / macOS Keychain / Linux libsecret）不可用。' +
      '本次运行中凭据仅保存在内存，重启后需重新输入密码。' +
      '已输入的密码仍可正常连接，但不会持久化到磁盘。' +
      'Linux 用户可安装 gnome-keyring 或 kwallet 以启用加密持久化。'
  })
  console.warn(
    '[vault] safeStorage 不可用，降级为内存临时态。凭据不会持久化，重启后需重新输入。'
  )
}

function encrypt(plain: string): string {
  return safeStorage.encryptString(plain).toString('base64')
}

function decrypt(cipher: string): string | undefined {
  try {
    return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
  } catch {
    // 换机器 / 换系统账户后无法解密：视为无该凭据
    return undefined
  }
}

/** 批量写入凭据：一次读改写（导入上千条时逐条写会产生上千次落盘） */
export async function setSecretsBulk(entries: Array<[string, PlainSecret]>): Promise<void> {
  if (entries.length === 0) return
  const cleaned = entries.map(([id, s]): [string, PlainSecret] => [
    id,
    {
      password: s.password || undefined,
      passphrase: s.passphrase || undefined,
      proxyPassword: s.proxyPassword || undefined
    }
  ])

  if (!safeStorage.isEncryptionAvailable()) {
    warnVaultDegraded()
    for (const [id, s] of cleaned) {
      if (s.password || s.passphrase || s.proxyPassword) memoryFallback.set(id, s)
      else memoryFallback.delete(id)
    }
    return
  }

  for (const [id] of cleaned) memoryFallback.delete(id)
  await store.update((all) => {
    const next = { ...all }
    for (const [id, s] of cleaned) {
      const entry: StoredSecret = {}
      if (s.password) entry.password = encrypt(s.password)
      if (s.passphrase) entry.passphrase = encrypt(s.passphrase)
      if (s.proxyPassword) entry.proxyPassword = encrypt(s.proxyPassword)
      if (Object.keys(entry).length === 0) delete next[id]
      else next[id] = entry
    }
    return next
  })
}

/**
 * 整体替换全部凭据：供连接「覆盖全部」导入使用。
 *
 * 不能复用 setSecretsBulk：它会保留旧连接 id 对应的密文，导致被清空的旧连接
 * 密码永远残留在 secrets.json 里；safeStorage 不可用时也必须清空磁盘上的旧文件，
 * 避免下次加密服务恢复后旧密文重新生效。
 */
export async function replaceAllSecrets(entries: Array<[string, PlainSecret]>): Promise<void> {
  const cleaned = entries.map(([id, s]): [string, PlainSecret] => [
    id,
    {
      password: s.password || undefined,
      passphrase: s.passphrase || undefined,
      proxyPassword: s.proxyPassword || undefined
    }
  ])

  if (!safeStorage.isEncryptionAvailable()) {
    warnVaultDegraded()
    await store.write({})
    memoryFallback.clear()
    for (const [id, s] of cleaned) {
      if (s.password || s.passphrase || s.proxyPassword) memoryFallback.set(id, s)
    }
    return
  }

  const next: Record<string, StoredSecret> = {}
  for (const [id, s] of cleaned) {
    const entry: StoredSecret = {}
    if (s.password) entry.password = encrypt(s.password)
    if (s.passphrase) entry.passphrase = encrypt(s.passphrase)
    if (s.proxyPassword) entry.proxyPassword = encrypt(s.proxyPassword)
    if (Object.keys(entry).length > 0) next[id] = entry
  }
  await store.write(next)
  memoryFallback.clear()
}

/** 捕获凭据的原始密文和内存降级值，供跨文件替换失败时回滚 */
export async function snapshotSecrets(): Promise<SecretSnapshot> {
  const stored = await store.read()
  return {
    stored: Object.fromEntries(Object.entries(stored).map(([id, entry]) => [id, { ...entry }])),
    memory: [...memoryFallback.entries()].map(([id, secret]) => [id, { ...secret }])
  }
}

/** 恢复替换前的凭据状态，写盘成功后再更新内存降级缓存 */
export async function restoreSecrets(snapshot: SecretSnapshot): Promise<void> {
  await store.write(snapshot.stored)
  memoryFallback.clear()
  for (const [id, secret] of snapshot.memory) memoryFallback.set(id, secret)
}

export async function setSecret(connectionId: string, secret: PlainSecret): Promise<void> {
  const clean: PlainSecret = {
    password: secret.password || undefined,
    passphrase: secret.passphrase || undefined,
    proxyPassword: secret.proxyPassword || undefined
  }

  if (!safeStorage.isEncryptionAvailable()) {
    warnVaultDegraded()
    if (clean.password || clean.passphrase || clean.proxyPassword) {
      memoryFallback.set(connectionId, clean)
      return
    }
    /*
     * 清空凭据时不能只删内存副本就 return：磁盘上可能还压着上一次（同机器
     * 早期版本 / 别的入口写入）加密的记录，删不掉等于「清空」是假的，
     * 下次系统恢复了 safeStorage 又会把它读出来。
     */
    memoryFallback.delete(connectionId)
    await store.update((all) => {
      if (!(connectionId in all)) return all
      const next = { ...all }
      delete next[connectionId]
      return next
    })
    return
  }

  memoryFallback.delete(connectionId)
  await store.update((all) => {
    const next = { ...all }
    const entry: StoredSecret = {}
    if (clean.password) entry.password = encrypt(clean.password)
    if (clean.passphrase) entry.passphrase = encrypt(clean.passphrase)
    if (clean.proxyPassword) entry.proxyPassword = encrypt(clean.proxyPassword)
    if (Object.keys(entry).length === 0) delete next[connectionId]
    else next[connectionId] = entry
    return next
  })
}

export async function getSecret(connectionId: string): Promise<PlainSecret> {
  if (!safeStorage.isEncryptionAvailable()) {
    return memoryFallback.get(connectionId) ?? {}
  }
  const all = await store.read()
  const entry = all[connectionId]
  if (!entry) return {}
  return {
    password: entry.password ? decrypt(entry.password) : undefined,
    passphrase: entry.passphrase ? decrypt(entry.passphrase) : undefined,
    proxyPassword: entry.proxyPassword ? decrypt(entry.proxyPassword) : undefined
  }
}

export async function hasSecret(connectionId: string): Promise<boolean> {
  if (!safeStorage.isEncryptionAvailable()) {
    const s = memoryFallback.get(connectionId)
    return Boolean(s && (s.password || s.passphrase))
  }
  const all = await store.read()
  const entry = all[connectionId]
  return Boolean(entry && (entry.password || entry.passphrase))
}

/** 是否保存了代理密码（编辑连接时的"留空保持不变"提示用） */
export async function hasProxyPassword(connectionId: string): Promise<boolean> {
  if (!safeStorage.isEncryptionAvailable()) {
    return Boolean(memoryFallback.get(connectionId)?.proxyPassword)
  }
  const all = await store.read()
  return Boolean(all[connectionId]?.proxyPassword)
}

export async function deleteSecret(connectionId: string): Promise<void> {
  memoryFallback.delete(connectionId)
  /*
   * 不能因为 safeStorage 现在不可用就直接 return。
   * 加密可用时写下的条目仍留在磁盘上：这个环境里 safeStorage 临时失效
   * （比如 keyring 没起来），用户删连接、删密码都不会真删，
   * 等下次可用时旧密文又活过来了。
   * 不可用时 read() 拿到的是空表，update 是「删一个本来就没有的键」，
   * 不会破坏已有条目，所以无条件执行是安全的。
   */
  await store.update((all) => {
    const next = { ...all }
    delete next[connectionId]
    return next
  })
}
