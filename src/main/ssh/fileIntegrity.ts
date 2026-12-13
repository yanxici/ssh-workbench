import { randomUUID } from 'node:crypto'

export function backupPath(path: string): string {
  return `${path}.portix-bak-${randomUUID()}`
}

export function checkSize(actual: number, expected: number): void {
  if (expected >= 0 && actual !== expected) {
    throw new Error(`传输字节数不符，实际 ${actual}，预期 ${expected}，已中止提交`)
  }
}

// 备份失败时不能进入写入阶段。恢复失败时保留唯一可供手动恢复的副本。
export async function withFileBackup(
  backup: string,
  save: () => Promise<void>,
  commit: () => Promise<void>,
  restore: () => Promise<void>,
  cleanup: () => Promise<void>
): Promise<void> {
  try {
    await save()
  } catch (error) {
    throw new Error(`备份原文件失败，已中止覆盖（${backup}）：${String(error)}`)
  }
  try {
    await commit()
  } catch (error) {
    try {
      await restore()
    } catch (restoreError) {
      throw new Error(
        `写入失败：${String(error)}。恢复失败：${String(restoreError)}。请从 ${backup} 手动恢复`
      )
    }
    // 恢复成功后才清理临时备份，避免复制式回滚残留 .portix-bak-*
    await cleanup().catch(() => undefined)
    throw error
  }
  await cleanup()
}
