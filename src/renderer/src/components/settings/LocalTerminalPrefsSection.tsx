import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { Folder, FolderOpen, X } from 'lucide-react'
import type { LocalShellInfo } from '@shared/types'
import { Toggle } from '@/components/ui'
import { useSettingsStore } from '@/stores/settingsStore'
import { useI18n } from '@/i18n'
import { call } from '@/lib/ipc'
import { isImeComposing } from '@/lib/ime'
import { buildShellOptions, normalizeDefaultShell } from '@/lib/localShellPrefs'
import { Row } from './sectionUi'

/**
 * 设置 → 本地终端（默认 Shell / 默认起始目录）。
 *
 * 单独成组件：TerminalSection 管的是 xterm 渲染参数，这里管本地 PTY 的启动参数，
 * 而且要异步探测 Shell 列表，塞进去会让那个文件同时承担两种生命周期。
 */
export function LocalTerminalPrefsSection(): React.JSX.Element {
  const terminal = useSettingsStore((s) => s.settings.terminal)
  const update = useSettingsStore((s) => s.update)
  const { t } = useI18n()
  const [shells, setShells] = useState<LocalShellInfo[]>([])

  useEffect(() => {
    let alive = true
    void call(window.api.session.listLocalShells(), {
      errorTitle: t('term.local.listFailed')
    }).then((list) => {
      if (alive && list) setShells(list)
    })
    return () => {
      alive = false
    }
    // 只在挂载时探测一次：t 随语言变化，不该因此重复探测
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const setTerminal = (patch: Partial<typeof terminal>): void => {
    // 读最新值再合并：避免与同页其它终端设置的提交互相覆盖
    const latest = useSettingsStore.getState().settings.terminal
    void update({ terminal: { ...latest, ...patch } })
  }

  const currentShell = normalizeDefaultShell(terminal.defaultShell)
  const options = buildShellOptions(shells, currentShell)
  const savedCwd = terminal.defaultCwd ?? ''

  const [draft, setDraft] = useState(savedCwd)
  const focused = useRef(false)
  // 外部改动（别的窗口 / 清除按钮）同步到草稿，但用户正在输入时不抢
  useEffect(() => {
    if (!focused.current) setDraft(savedCwd)
  }, [savedCwd])

  const commitCwd = (raw: string): void => {
    const next = raw.trim()
    setDraft(next)
    if (next !== savedCwd) setTerminal({ defaultCwd: next })
  }

  return (
    <>
      <Row label={t('term.local.prefs.shell')} hint={t('term.local.prefs.shellHint')}>
        <select
          className="input h-7 w-48"
          value={currentShell}
          onChange={(e) => setTerminal({ defaultShell: e.target.value })}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.missing
                ? t('term.local.prefs.shellMissing', { id: o.value })
                : (o.label ?? t('term.local.auto'))}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t('term.local.prefs.cwd')} hint={t('term.local.prefs.cwdHint')}>
        {/*
          * One nowrap group: Row's control slot wraps, which dropped the icon buttons onto
          * their own line; bordered square btn (no ghost) keeps them flush with the input height
          */}
        <div className="flex items-center gap-1">
          <input
            className="input h-7 w-56 min-w-0"
            value={draft}
            spellCheck={false}
            placeholder={t('term.local.prefs.cwdPlaceholder')}
            title={draft || undefined}
            onFocus={() => {
              focused.current = true
            }}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={(e) => {
              focused.current = false
              commitCwd(e.target.value)
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
          />
          <button
            type="button"
            className="btn h-7 w-7 px-0 text-ink-3"
            title={t('term.local.prefs.cwdBrowse')}
            aria-label={t('term.local.prefs.cwdBrowse')}
            onClick={() => {
              void call(
                window.api.dialog.pickDir({
                  title: t('term.local.prefs.cwdBrowse'),
                  defaultPath: savedCwd || undefined
                }),
                { errorTitle: t('term.local.prefs.cwdBrowseFailed') }
              ).then((picked) => {
                if (picked) commitCwd(picked)
              })
            }}
          >
            <Folder size={13} className="shrink-0" />
          </button>
          <button
            type="button"
            className="btn h-7 w-7 px-0 text-ink-3"
            title={t('term.local.prefs.cwdOpen')}
            aria-label={t('term.local.prefs.cwdOpen')}
            disabled={!savedCwd}
            onClick={() => {
              void call(window.api.transfer.openDir(savedCwd), {
                errorTitle: t('term.local.openCwdFailed')
              })
            }}
          >
            <FolderOpen size={13} className="shrink-0" />
          </button>
          <button
            type="button"
            className="btn h-7 w-7 px-0 text-ink-3 hover:text-danger"
            title={t('term.local.prefs.cwdClear')}
            aria-label={t('term.local.prefs.cwdClear')}
            disabled={!savedCwd && !draft}
            onClick={() => commitCwd('')}
          >
            <X size={13} className="shrink-0" />
          </button>
        </div>
      </Row>
      <Row
        label={t('term.local.prefs.showShellPicker')}
        hint={t('term.local.prefs.showShellPickerHint')}
      >
        <Toggle
          checked={terminal.showShellPicker !== false}
          onChange={(next) => setTerminal({ showShellPicker: next })}
        />
      </Row>
    </>
  )
}
