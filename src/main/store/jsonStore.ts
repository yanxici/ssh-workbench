import { promises as fs } from 'node:fs'
import { basename } from 'node:path'
import {
  atomicWriteJson,
  commitRecoveryBackup,
  dataDir,
  notifyCorrupt,
  notifyStoreWriteError,
  observeTmpName,
  onStoreCorrupt,
  onStoreNotice,
  onStoreWriteError,
  readRecoveryBackup,
  recoveryPathOf,
  renameCorruptFile,
  resetStoreNoticeDedupForTests,
  statFileSignature,
  type AtomicWriteOptions,
  type StoreCorruptNotifier,
  type StoreNoticeNotifier,
  type StoreNoticePayload,
  type StoreWriteErrorNotifier,
  type StoreWriteErrorPayload
} from './jsonStoreHelpers'

export {
  dataDir,
  observeTmpName,
  onStoreCorrupt,
  onStoreNotice,
  onStoreWriteError,
  recoveryPathOf,
  resetStoreNoticeDedupForTests,
  type AtomicWriteOptions,
  type StoreCorruptNotifier,
  type StoreNoticeNotifier,
  type StoreNoticePayload,
  type StoreWriteErrorNotifier,
  type StoreWriteErrorPayload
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
  private recoveryPending = false
  private recoveryDiskSig: string | null = null
  private writeGen = 0
  private writesInFlight = 0
  private mutateChain: Promise<void> = Promise.resolve()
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
      if (this.recoveryPending && fresh === this.recoveryDiskSig) return this.cache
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
        if (gen !== this.writeGen || this.writesInFlight > 0 || this.pendingDebounced !== null) {
          return this.cache ?? this.fallback()
        }
        return this.handleMissingOrCorrupt(mode, 'missing', gen)
      }
      if (mode === 'mutate') {
        throw new Error(
          `读取 ${this.file} 失败（文件可能被其他程序临时占用），已放弃本次写入以免覆盖数据：` +
            (err instanceof Error ? err.message : String(err))
        )
      }
      return this.cache ?? this.fallback()
    }

    if (gen !== this.writeGen || this.writesInFlight > 0 || this.pendingDebounced !== null) {
      return this.cache ?? this.fallback()
    }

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
      if (gen !== this.writeGen || this.writesInFlight > 0 || this.pendingDebounced !== null) {
        return this.cache ?? this.fallback()
      }
      return this.handleMissingOrCorrupt(mode, 'corrupt', gen)
    }

    // 主文件健康时仅在 mutateChain 串行且无在途写盘/防抖时清理残留 .portix-recover，
    // 避免并发读取删除 Windows DLP 降级直写正在使用的恢复备份。
    await this.cleanupStaleRecovery(mode, gen)
    const sig = await this.statSignature()
    if (gen !== this.writeGen || this.writesInFlight > 0 || this.pendingDebounced !== null) {
      return this.cache ?? this.fallback()
    }
    this.cache = parsed
    this.cacheSignature = sig
    this.recoveryPending = false
    this.recoveryDiskSig = null
    return parsed
  }

  private enqueue<R>(fn: () => Promise<R> | R): Promise<R> {
    const step = this.mutateChain.then(fn)
    this.mutateChain = step.then(
      () => undefined,
      () => undefined
    )
    return step
  }

  private async cleanupStaleRecovery(mode: 'read' | 'mutate', gen: number): Promise<void> {
    const run = async (): Promise<void> => {
      if (gen !== this.writeGen || this.writesInFlight > 0 || this.pendingDebounced !== null) return
      await fs.rm(recoveryPathOf(this.file), { force: true }).catch(() => undefined)
    }
    if (mode === 'mutate') {
      await run()
      return
    }
    await this.enqueue(run)
  }

  private handleMissingOrCorrupt(
    mode: 'read' | 'mutate',
    kind: 'missing' | 'corrupt',
    gen: number
  ): Promise<T> {
    if (mode === 'mutate') {
      return this.handleMissingOrCorruptLocked(kind, gen)
    }
    return this.enqueue(() => this.handleMissingOrCorruptLocked(kind, gen))
  }

  private async handleMissingOrCorruptLocked(
    kind: 'missing' | 'corrupt',
    gen: number
  ): Promise<T> {
    if (gen !== this.writeGen || this.writesInFlight > 0 || this.pendingDebounced !== null) {
      return this.cache ?? this.fallback()
    }

    // 串行锁内重读主文件：若已被其他恢复或写入修复，直接更新缓存并返回，避免误隔离或覆盖。
    let diskState: 'missing' | 'corrupt' | 'other-error' = kind
    try {
      const freshRaw = await fs.readFile(this.file, 'utf-8')
      const freshParsed = JSON.parse(freshRaw.replace(/^\uFEFF/, '')) as T
      this.cache = freshParsed
      this.cacheSignature = await this.statSignature()
      return freshParsed
    } catch (err) {
      if (err instanceof SyntaxError) {
        diskState = 'corrupt'
      } else if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        diskState = 'missing'
      } else {
        diskState = 'other-error'
      }
    }

    if (diskState === 'other-error') return this.cache ?? this.fallback()

    const healed = await this.recoverLocked()
    if (healed.handled) return healed.value

    if (diskState === 'corrupt') {
      const backup = await this.renameCorrupt()
      if (backup !== null) {
        notifyCorrupt(this.file, backup)
        this.writeGen += 1
        this.cacheSignature = await this.statSignature()
        this.cache = this.fallback()
        return this.cache
      }
      return this.cache ?? this.fallback()
    }

    this.cacheSignature = await this.statSignature()
    this.cache = this.fallback()
    return this.cache
  }

  private async recoverLocked(): Promise<{ handled: true; value: T } | { handled: false }> {
    const found = await readRecoveryBackup<T>(this.file)
    if (!found.found) return { handled: false }
    this.writeGen += 1
    this.cache = found.value
    this.writesInFlight += 1
    try {
      const persisted = await commitRecoveryBackup(
        this.file,
        found.value,
        found.backup,
        this.options.writeOptions
      )
      const sig = await this.statSignature()
      this.recoveryPending = !persisted
      this.recoveryDiskSig = persisted ? null : sig
      this.cacheSignature = persisted ? sig : null
    } finally {
      this.writesInFlight -= 1
    }
    return { handled: true, value: found.value }
  }

  private async renameCorrupt(): Promise<string | null> {
    return renameCorruptFile(this.file)
  }

  private async statSignature(): Promise<string | null> {
    return statFileSignature(this.file)
  }

  /** 手动让缓存失效（若有挂起防抖写入则先保持内存真相不被误清空） */
  invalidate(): void {
    if (this.pendingDebounced !== null) return
    this.cache = null
    this.cacheSignature = null
    this.recoveryPending = false
    this.recoveryDiskSig = null
  }

  /** 读-改-写并立即落盘：取消任何较旧的待防抖快照，失败时回滚到真实磁盘基线 */
  async update(fn: (current: T) => T): Promise<T> {
    return this.enqueue(async () => {
      const current = await this.readForMutate()
      const next = fn(current)
      const baseline = this.takePendingBaseline()
      await this.commit(next, baseline)
      return next
    })
  }

  /** 无条件覆盖写入并立即落盘 */
  async write(value: T): Promise<void> {
    await this.enqueue(async () => {
      const baseline = this.takePendingBaseline()
      await this.commit(value, baseline)
    })
  }

  /**
   * 防抖合并读-改-写：立即串行更新内存状态并合并高频磁盘写入。
   * 保留首次排队的 deadline，连续高频触发也不会无限推迟落盘；
   * 调用 `flush()` 或 `JsonStore.flushAll()` 会立即提交挂起快照。
   */
  async updateDebounced(fn: (current: T) => T, delayMs?: number): Promise<T> {
    const delay = Math.max(0, delayMs ?? this.options.debounceMs ?? 50)
    if (delay === 0) return this.update(fn)
    return this.enqueue(async () => {
      const current = await this.readForMutate()
      const next = fn(current)
      this.queueDebounced(next, delay)
      return next
    })
  }

  /** 防抖合并覆盖写入 */
  async writeDebounced(value: T, delayMs?: number): Promise<void> {
    const delay = Math.max(0, delayMs ?? this.options.debounceMs ?? 50)
    if (delay === 0) {
      await this.write(value)
      return
    }
    await this.enqueue(() => {
      this.queueDebounced(value, delay)
    })
  }

  /** 立即排空当前实例挂起的防抖快照并等待写盘完成 */
  async flush(): Promise<void> {
    await this.enqueue(async () => {
      const pending = this.pendingDebounced
      if (!pending) return
      this.clearPendingDebounced()
      await this.commitPending(pending)
    })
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
        void this.flush().catch((err) => {
          const message = err instanceof Error ? err.message : String(err)
          const code = (err as NodeJS.ErrnoException | undefined)?.code
          console.error(`[jsonStore] debounced flush failed (${this.file}):`, err)
          notifyStoreWriteError({
            file: this.file,
            fileName: basename(this.file),
            error: message,
            code
          })
        })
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

  private takePendingBaseline(): { prevCache: T | null; prevSignature: string | null } | undefined {
    const pending = this.pendingDebounced
    this.clearPendingDebounced()
    return pending ? { prevCache: pending.prevCache, prevSignature: pending.prevSignature } : undefined
  }

  private async commit(
    next: T,
    baseline?: { prevCache: T | null; prevSignature: string | null }
  ): Promise<void> {
    const prevCache = baseline ? baseline.prevCache : this.cache
    const prevSignature = baseline ? baseline.prevSignature : this.cacheSignature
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
    this.recoveryPending = false
    this.recoveryDiskSig = null
  }
}
