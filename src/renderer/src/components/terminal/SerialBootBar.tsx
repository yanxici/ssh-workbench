import type * as React from 'react'
import { ChevronRight, Gauge, Play, Radio, Usb } from 'lucide-react'
import type { SessionUi } from '@/stores/sessionStore'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { useSerialBoot } from './serialBoot/useSerialBoot'
import { SerialBootPanel } from './serialBoot/SerialBootPanel'

/**
 * 串口会话顶部的刷机引导条。
 *
 * 存在的理由：7628 的 U-Boot 刷机是一条**时序很紧的键盘序列**——
 * 上电 2 秒内按 2 进命令行、输 Y 但别回车、回车、再回车、输固件名、回车。
 * 以前这套动作靠人对着文档数秒、手敲，错一步就重来一遍上电。
 * 这里把「时序」和「该敲什么」变成按钮，人只负责上电。
 *
 * 四条设计约束：
 *   1. 不抢串口输入。用户随时可以在终端里自己敲，引导条只是快捷方式。
 *   2. 波特率只「显示 + 可选地改」。默认值来自连接配置；改是就地改驱动，
 *      不回写连接配置 —— 用户可能只是想看看另一个速率下有没有输出，
 *      不该因此永久改掉自己保存的连接。
 *   3. 自动发 '2' 是**可选**的：勾了才在倒计时结束时发，默认不勾 ——
 *      万一板子已经在命令行里，多按一个 2 会打断正在输入的命令。
 *   4. 波特率与 BREAK 放在刷机三步之前、单独一段：它们不是刷机步骤，
 *      是「设备不吐字 / 要打断自动启动」时的排查手段。
 *
 * 本文件只保留折叠头；状态与动作见 ./serialBoot/useSerialBoot，展开内容见 SerialBootPanel。
 */

interface Props {
  session: SessionUi
}

export function SerialBootBar({ session }: Props): React.JSX.Element {
  const { t } = useI18n()
  const boot = useSerialBoot(session)
  const { open, setOpen, phase, remaining, server, sessionBaud } = boot

  return (
    <div className="shrink-0 border-b border-edge bg-panel/60">
      {
        /* 折叠头：一行说清"这条是干什么的" + 当前波特率 */
      }
      <button
        className="flex h-7 w-full min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap px-3 text-left text-2xs text-ink-3 hover:text-ink-2"
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronRight size={11} className={cn('chev-rot shrink-0', open && 'rotate-90')} />
        <Usb size={11} className="shrink-0" />
        <span className="shrink-0 text-ink-2">{t('term.serial.barTitle')}</span>
        <span className="min-w-0 truncate text-ink-3">{t('term.serial.barSub')}</span>
        {sessionBaud !== undefined && (
          <span className="flex shrink-0 items-center gap-0.5 font-mono text-ink-3">
            <Gauge size={10} />
            {sessionBaud}
          </span>
        )}
        {phase !== 'idle' && (
          <span className="ml-auto flex items-center gap-1 text-accent">
            <Play size={10} />
            {phase === 'wait'
              ? t('term.serial.waitBurst', { sec: (Math.ceil(remaining / 100) / 10).toFixed(1) })
              : t('term.serial.bursting')}
          </span>
        )}
        {phase === 'idle' && server?.running && (
          <span className="ml-auto flex items-center gap-1 text-success">
            <Radio size={10} />
            TFTP {server.port} · {server.file}
          </span>
        )}
      </button>

      {open && <SerialBootPanel session={session} boot={boot} />}
    </div>
  )
}
