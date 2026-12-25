import type { UiLanguage } from '@shared/types'
import { zhCommands } from './locales/commands'
import { zhCommon } from './locales/common'
import { zhConnections } from './locales/connections'
import { zhFiles } from './locales/files'
import { zhPanels } from './locales/panels'
import { zhSettings } from './locales/settings'
import { zhTerminal } from './locales/terminal'

export type Lang = UiLanguage

const zh = {
  ...zhSettings,
  ...zhCommon,
  ...zhConnections,
  ...zhTerminal,
  ...zhFiles,
  ...zhCommands,
  ...zhPanels
} as const

export type I18nKey = keyof typeof zh

/**
 * 仅同步内置中文底座以保留 I18nKey 类型推导与 tNow() 同步语义；
 * 英文词典经 ./enBundle.ts 拆进独立异步 chunk，首屏冷启动按需加载。
 */
const DICTS: Partial<Record<Lang, Record<I18nKey, string>>> = { 'zh-CN': zh }

let activeLang: Lang = 'zh-CN'
let enLoadPromise: Promise<void> | null = null

export function setActiveLang(lang: Lang): void {
  activeLang = lang
}

export function getActiveLang(): Lang {
  return activeLang
}

export function isLangLoaded(lang: Lang): boolean {
  return lang === 'zh-CN' || DICTS[lang] !== undefined
}

/** 幂等按需加载目标语言词典；并发共享同一个 Promise，失败后清空以允许重试 */
export function ensureLangLoaded(lang: Lang): Promise<void> {
  if (isLangLoaded(lang)) return Promise.resolve()
  if (enLoadPromise) return enLoadPromise
  enLoadPromise = import('./enBundle')
    .then(({ enDict }) => {
      DICTS.en = enDict
    })
    .catch((err) => {
      enLoadPromise = null
      throw err
    })
  return enLoadPromise
}

/**
 * 取一条文案。纯函数模块，零 React/Zustand/Electron 依赖，供 stores / lib 与组件共用。
 */
export function translate(
  key: I18nKey,
  lang: Lang,
  vars?: Record<string, string | number>
): string {
  const raw = DICTS[lang]?.[key] ?? zh[key] ?? key
  if (!vars) return raw
  return raw.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in vars ? String(vars[name]) : whole
  )
}

/** 非 React 模块（stores / lib）使用的同步取词入口 */
export function tNow(key: I18nKey, vars?: Record<string, string | number>): string {
  return translate(key, activeLang, vars)
}
