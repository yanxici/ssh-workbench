import { promises as fs } from 'node:fs'
import {
  atomicWriteJson,
  dataDir,
  notifyCorrupt,
  observeTmpName,
  onStoreCorrupt,
  onStoreNotice,
  recoveryPathOf,
  renameCorruptFile,
  resetStoreNoticeDedupForTests,
  statFileSignature,
  tryRecoverFromBackup,
  type AtomicWriteOptions,
  type StoreCorruptNotifier,
  type StoreNoticeNotifier,
  type StoreNoticePayload
} from './jsonStoreHelpers'

export {
  dataDir,
  observeTmpName,
  onStoreCorrupt,
  onStoreNotice,
  recoveryPathOf,
  resetStoreNoticeDedupForTests,
  type AtomicWriteOptions,
  type StoreCorruptNotifier,
  type StoreNoticeNotifier,
  type StoreNoticePayload
}

export interface JsonStoreOptions {
  /** 默认防抖合并延迟（ms）；0 表示不自动防抖（仍可显式调用 updateDebounced/writeDebounced） */
  debounceMs?: number
  /** 写盘参数透传（主要用于测试注入 Windows DLP 模拟） */
  writeOptions?: AtomicWriteOptions
}

interface PendingDebounced<T> {
  value: T
  gen: number
  prevCache: T | null
  prevSignature: string | null
  deadline: number
}

const allStores = new Set<JsonStore<unknown>>()

/**
 * 通用 JSON 文件存储：
 * - 原子写（唯一临时文件 + fsync + renameWithRetry）+ Windows DLP `.portix-recover` 安全降级覆写；
 * - 读-改-写串行化 + 缺失/损坏时优先从 `.portix-recover` 自动恢复；
 * - 按文件防抖合并落盘（兼容 `JsonStore.flushAll()` 退出刷盘）。
 */
export class JsonStore<T> {
  private cache: T | null = null
  private cacheSignature: string | null = null
  private writeGen = 0
  private writesInFlight = 0
  private mutateChain: Promise<void> = Promise.resolve()
  private corruptBackup = ''
  private pendingDebounced: PendingDebounced<T> | null = null
  private pendingTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly file: string,
    private readonly fallback: () => T,
    private readonly options: JsonStoreOptions = {}
  ) {
    allStores.add(this)
  }

  /**
   * 排空所有实例的待防抖快照与在途写入（退出前调用）。
   * 循环等待直到不再挂出新的待写任务，单个 store 失败不阻塞退出。
   */
  static async flushAll(): Promise<void> {
    for (let round = 0; round < 20; round += 1) {
      await Promise.all([...allStores].map((s) => s.flush().catch(() => undefined)))
      const snapshot = new Map<JsonStore<unknown>, Promise<void>>()
      for (const s of allStores) snapshot.set(s, s.mutateChain)
      await Promise.all(snapshot.values())
      await new Promise<void>((resolve) => setImmediate(resolve))
      let changed = false
      for (const s of allStores) {
        if (s.pendingDebounced !== null || snapshot.get(s) !== s.mutateChain) {
          changed = true
          break
        }
      }
      if (!changed) break
    }
  }

  /** 文件（或可恢复的 .portix-recover 备份）是否存在 */
  async exists(): Promise<boolean> {
    try {
      await fs.access(this.file)
      return true
    } catch {
      try {
        await fs.access(recoveryPathOf(this.file))
        return true
      } catch {
        return false
      }
    }
  }

  async read(): Promise<T> {
    // 有未落盘的防抖快照或正在写盘时，内存缓存严格新于磁盘
    if ((this.pendingDebounced !== null || this.writesInFlight > 0) && this.cache !== null) {
      return this.cache
    }
    if (this.cache !== null) {
      const fresh = await this.statSignature()
      if (fresh !== null && fresh === this.cacheSignature) return this.cache
    }
    return this.load('read')
  }

  private async readForMutate(): Promise<T> {
    if (this.cache !== null) return this.cache
    return this.load('mutate')
  }

  private async load(mode: 'read' | 'mutate'): Promise<T> {
    const gen = this.writeGen
    if (this.writesInFlight > 0 || this.pendingDebounced !== null) {
      return this.cache ?? this.fallback()
    }

    let raw: string
    try {
      raw = await fs.readFile(this.file, 'utf-8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        const healed = await this.recoverIfAvailable(gen)
        if (healed.handled) return healed.value
        const sig = await this.statSignature()
        if (gen !== this.writeGen || this.writesInFlight > 0) return this.cache ?? this.fallback()
        this.cacheSignature = sig
        this.cache = this.fallback()
        return this.cache
      }
      if (mode === 'mutate') {
        throw new Error(
          `读取 ${this.file} 失败（文件可能被其他程序临时占用），已放弃本次写入以免覆盖数据：` +
            (err instanceof Error ? err.message : String(err))
        )
      }
      return this.cache ?? this.fallback()
    }

    if (gen !== this.writeGen || this.writesInFlight > 0) return this.cache ?? this.fallback()

    let parsed: T
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as T
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        if (mode === 'mutate') {
          throw new Error(
            `读取 ${this.file} 失败，已放弃本次写入以免覆盖数据：` +
              (err instanceof Error ? err.message : String(err))
          )
        }
        return this.cache ?? this.fallback()
      }
      if (gen !== this.writeGen || this.writesInFlight > 0) return this.cache ?? this.fallback()

      // 主文件损坏时先尝试同目录 .portix-recover 恢复，避免白白隔离并清空数据
      const healed = await this.recoverIfAvailable(gen)
      if (healed.handled) return healed.value

      let isolated = false
      if (mode === 'mutate') {
        isolated = (await this.renameCorrupt()) !== null
      } else {
        isolated = await this.isolateCorrupt(gen)
      }
      if (isolated) notifyCorrupt(this.file, this.corruptBackup)
      const sig = isolated ? await this.statSignature() : null
      if (!isolated || gen !== this.writeGen || this.writesInFlight > 0) {
        return this.cache ?? this.fallback()
      }
      this.cacheSignature = sig
      this.cache = this.fallback()
      return this.cache
    }

    // 主文件健康时顺手清理历史残留的 .portix-recover
    void fs.rm(recoveryPathOf(this.file), { force: true }).catch(() => undefined)
    const sig = await this.statSignature()
    if (gen !== this.writeGen || this.writesInFlight > 0) return this.cache ?? this.fallback()
    this.cache = parsed
    this.cacheSignature = sig
    return parsed
  }

  private async recoverIfAvailable(gen: number): Promise<{ handled: true; value: T } | { handled: false }> {
    const recovered = await tryRecoverFromBackup<T>(this.file, this.options.writeOptions)
    if (!recovered.recovered) return { handled: false }
    if (gen !== this.writeGen || this.writesInFlight > 0) {
      return { handled: true, value: this.cache ?? recovered.value }
    }
    this.cache = recovered.value
    this.cacheSignature = await this.statSignature()
    return { handled: true, value: recovered.value }
  }

  private async isolateCorrupt(gen: number): Promise<boolean> {
    let isolated = false
    const step = this.mutateChain.then(async () => {
      if (gen !== this.writeGen || this.writesInFlight > 0) return
      isolated = (await this.renameCorrupt()) !== null
    })
    this.mutateChain = step.then(
      () => undefined,
      () => undefined
    )
    await step
    return isolated
  }

  private async renameCorrupt(): Promise<string | null> {
    const backup = await renameCorruptFile(this.file)
    if (backup !== null) this.corruptBackup = backup
    return backup
  }

  private async statSignature(): Promise<string | null> {
    return statFileSignature(this.file)
  }

  /** 手动让缓存失效（若有挂起防抖写入则先保持内存真相不被误清空） */
  invalidate(): void {
    if (this.pendingDebounced !== null) return
    this.cache = null
    this.cacheSignature = null
  }

  /** 读-改-写并立即落盘：取消任何较旧的待防抖快照，防止旧快照反向覆盖新值 */
  async update(fn: (current: T) => T): Promise<T> {
    let next!: T
    const step = this.mutateChain.then(async () => {
      const current = await this.readForMutate()
      next = fn(current)
      this.clearPendingDebounced()
      await this.commit(next)
    })
    this.mutateChain = step.then(
      () => undefined,
      () => undefined
    )
    await step
    return next
  }

  /** 无条件覆盖写入并立即落盘 */
  async write(value: T): Promise<void> {
    const step = this.mutateChain.then(async () => {
      this.clearPendingDebounced()
      await this.commit(value)
    })
    this.mutateChain = step.then(
      () => undefined,
      () => undefined
    )
    await step
  }

  /**
   * 防抖合并读-改-写：立即串行更新内存状态并合并高频磁盘写入。
   * 保留首次排队的 deadline，连续高频触发也不会无限推迟落盘；
   * 调用 `flush()` 或 `JsonStore.flushAll()` 会立即提交挂起快照。
   */
  async updateDebounced(fn: (current: T) => T, delayMs?: number): Promise<T> {
    const delay = Math.max(0, delayMs ?? this.options.debounceMs ?? 50)
    if (delay === 0) return this.update(fn)
    let next!: T
    const step = this.mutateChain.then(async () => {
      const current = await this.readForMutate()
      next = fn(current)
      this.queueDebounced(next, delay)
    })
    this.mutateChain = step.then(
      () => undefined,
      () => undefined
    )
    await step
    return next
  }

  /** 防抖合并覆盖写入 */
  async writeDebounced(value: T, delayMs?: number): Promise<void> {
    const delay = Math.max(0, delayMs ?? this.options.debounceMs ?? 50)
    if (delay === 0) {
      await this.write(value)
      return
    }
    const step = this.mutateChain.then(() => {
      this.queueDebounced(value, delay)
    })
    this.mutateChain = step.then(
      () => undefined,
      () => undefined
    )
    await step
  }

  /** 立即排空当前实例挂起的防抖快照并等待写盘完成 */
  async flush(): Promise<void> {
    const step = this.mutateChain.then(async () => {
      const pending = this.pendingDebounced
      if (!pending) return
      this.clearPendingDebounced()
      await this.commitPending(pending)
    })
    this.mutateChain = step.then(
      () => undefined,
      () => undefined
    )
    await step
  }

  private queueDebounced(next: T, delayMs: number): void {
    const now = Date.now()
    const existing = this.pendingDebounced
    const prevCache = existing ? existing.prevCache : this.cache
    const prevSignature = existing ? existing.prevSignature : this.cacheSignature
    const deadline = existing ? existing.deadline : now + delayMs
    this.writeGen += 1
    this.cache = next
    this.pendingDebounced = {
      value: next,
      gen: this.writeGen,
      prevCache,
      prevSignature,
      deadline
    }
    if (!this.pendingTimer) {
      const wait = Math.max(0, deadline - now)
      this.pendingTimer = setTimeout(() => {
        this.pendingTimer = null
        void this.flush().catch(() => undefined)
      }, wait)
      this.pendingTimer.unref?.()
    }
  }

  private clearPendingDebounced(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer)
      this.pendingTimer = null
    }
    this.pendingDebounced = null
  }

  private async commitPending(pending: PendingDebounced<T>): Promise<void> {
    this.writesInFlight += 1
    try {
      await this.writeOnce(pending.value)
    } catch (err) {
      if (pending.gen === this.writeGen) {
        this.cache = pending.prevCache
        this.cacheSignature = pending.prevSignature
      }
      throw err
    } finally {
      this.writesInFlight -= 1
    }
  }

  private async commit(next: T): Promise<void> {
    const prevCache = this.cache
    const prevSignature = this.cacheSignature
    this.writeGen += 1
    const gen = this.writeGen
    this.cache = next
    this.writesInFlight += 1
    try {
      await this.writeOnce(next)
    } catch (err) {
      if (gen === this.writeGen) {
        this.cache = prevCache
        this.cacheSignature = prevSignature
      }
      throw err
    } finally {
      this.writesInFlight -= 1
    }
  }

  private async writeOnce(value: T): Promise<void> {
    await atomicWriteJson(this.file, value, this.options.writeOptions)
    this.cacheSignature = await this.statSignature()
  }
}
