import type * as React from 'react'
import { ChevronRight } from 'lucide-react'
import { cn, remoteDirname } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { buildCrumbs, WORKSPACE_SPOTS } from './explorerHelpers'

/**
 * 面包屑：只在「文件系统」Tab 出现 —— 工作区是快捷位置列表，
 * 顶上再放一条路径等于同一信息重复两次
 */
export function ExplorerBreadcrumbs({
  currentDir,
  onGoto
}: {
  currentDir: string
  onGoto: (dir: string) => void
}): React.JSX.Element {
  const crumbs = buildCrumbs(currentDir)
  return (
    <div className="scroll-thin flex h-7 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-edge px-1.5">
      {crumbs.map((c, i) => (
        <span key={c.path} className="flex shrink-0 items-center gap-0.5">
          {i > 0 && <ChevronRight size={10} className="text-ink-3/50" />}
          <button
            className={cn(
              'rounded-sm px-1 py-0.5 font-mono text-2xs transition-colors duration-fast hover:bg-hover',
              i === crumbs.length - 1 ? 'text-ink' : 'text-ink-3'
            )}
            onClick={() => onGoto(c.path)}
          >
            {c.label}
          </button>
        </span>
      ))}
    </div>
  )
}

/** 「工作区」Tab：常用位置快捷入口 */
export function ExplorerSpots({
  home,
  currentDir,
  onGoto
}: {
  home: string
  currentDir: string
  onGoto: (dir: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="shrink-0 border-b border-edge px-1.5 py-1.5">
      <div className="mb-1 px-1 text-3xs font-semibold uppercase tracking-wider text-ink-3/80">
        {t('files.ui.explorer.spotsTitle')}
      </div>
      {WORKSPACE_SPOTS.map((spot) => {
        const path = spot.get(home)
        const active = currentDir === path
        return (
          <button
            key={spot.labelKey}
            className={cn(
              'flex w-full cursor-default items-center gap-2 rounded-sm px-1.5 py-1 text-left text-xs transition-colors duration-fast',
              active ? 'bg-select text-ink' : 'text-ink-2 hover:bg-hover'
            )}
            onClick={() => onGoto(path)}
          >
            <span className={active ? 'text-accent' : 'text-ink-3'}>{spot.icon}</span>
            <span className="min-w-0 flex-1 truncate">{t(spot.labelKey)}</span>
            <span className="max-w-[120px] shrink-0 truncate font-mono text-3xs text-ink-3/80">
              {path}
            </span>
          </button>
        )
      })}
    </div>
  )
}

/** 底：当前目录 + 上级 */
export function ExplorerFooter({
  currentDir,
  hidden,
  onGoto
}: {
  currentDir: string
  hidden: boolean
  onGoto: (dir: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      className={cn(
        'flex h-7 shrink-0 items-center gap-1 border-t border-edge px-1.5 text-2xs text-ink-3',
        hidden && 'hidden'
      )}
    >
      <span className="min-w-0 flex-1 truncate font-mono" title={currentDir || undefined}>
        {currentDir || t('files.ui.noDirSelected')}
      </span>
      {currentDir && currentDir !== '/' && (
        <button
          className="rounded-sm px-1 py-0.5 transition-colors duration-fast hover:bg-hover hover:text-ink-2"
          onClick={() => onGoto(remoteDirname(currentDir) || '/')}
        >
          {t('files.ui.parentShort')}
        </button>
      )}
    </div>
  )
}
