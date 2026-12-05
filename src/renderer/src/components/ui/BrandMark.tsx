import { useId } from 'react'
import type * as React from 'react'
import { useIsDark } from '@/stores/settingsStore'

/**
 * Portix 专属几何品牌徽标（方案 A：端口触点 + 提示符）。
 *
 * 两套同源款式，按设计稿 4.1 节：
 * `solid` —— 深石墨圆角载体 + 翡翠绿符号，固定深底不随主题翻转，用于欢迎页这类需要独立品牌气场的位置。
 * `subtle` —— 去掉底板只留符号，颜色跟随明暗主题，用于标题栏、设置页侧栏这类 18px 的小尺寸位置，
 * 免得一块深色方块压在浅色外壳上抢视线。
 *
 * 左侧双纵向端口导轨代表 SSH 网络端口与物理串口，右侧折出提示符 `>` 与信号条 `_`。
 */
export type BrandMarkVariant = 'solid' | 'subtle'

export function BrandMark({
  size = 20,
  className,
  variant = 'solid'
}: {
  size?: number
  className?: string
  variant?: BrandMarkVariant
}): React.JSX.Element {
  const uid = useId().replace(/:/g, '')
  const bgId = `portix-bg-${uid}`
  const emId = `portix-em-${uid}`
  const isDark = useIsDark()
  const solid = variant === 'solid'

  const emeraldFrom = solid ? '#3FE8B0' : isDark ? '#2ED39A' : '#0A7E5C'
  const emeraldTo = solid ? '#0EA571' : isDark ? '#0EA571' : '#047857'
  const signal = solid ? '#6EE7B7' : isDark ? '#5CE5B5' : '#047857'
  const contactOpacity = solid ? 0.65 : 0.9

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        {solid && (
          <linearGradient id={bgId} x1="4" y1="2" x2="44" y2="46" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#19212A" />
            <stop offset="100%" stopColor="#0B0F14" />
          </linearGradient>
        )}
        <linearGradient id={emId} x1="12" y1="12" x2="38" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={emeraldFrom} />
          <stop offset="100%" stopColor={emeraldTo} />
        </linearGradient>
      </defs>
      {solid && (
        <rect
          x="1"
          y="1"
          width="46"
          height="46"
          rx="11"
          fill={`url(#${bgId})`}
          stroke="rgba(46,211,154,0.3)"
          strokeWidth="1.4"
        />
      )}
      {/*
        * subtle 没有底板托着，符号停留在原始坐标会显得又小又飘；
        * 以画布中心放大 1.25 倍，让 18px 下也能一眼认出是同一个标。
        */}
      <g transform={solid ? undefined : 'translate(24 24) scale(1.25) translate(-24 -24)'}>
        <rect x="10.5" y="15" width="3.8" height="7" rx="1.9" fill={`url(#${emId})`} opacity={contactOpacity} />
        <rect x="10.5" y="26" width="3.8" height="7" rx="1.9" fill={`url(#${emId})`} opacity={contactOpacity} />
        <path
          d="M19.5 15.5L29.5 24L19.5 32.5"
          stroke={`url(#${emId})`}
          strokeWidth="4.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M30.5 32.5H38"
          stroke={signal}
          strokeWidth="3.8"
          strokeLinecap="round"
        />
      </g>
    </svg>
  )
}
