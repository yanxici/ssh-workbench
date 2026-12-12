import type * as React from 'react'
import { cn } from '@/lib/utils'

export type GlassLevel = 'chrome' | 'float' | 'card'

export interface GlassSurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  level?: GlassLevel
  radius?: 1 | 2
  className?: string
  children: React.ReactNode
}

/**
 * 液态玻璃基础面片。
 *
 * 玻璃是高风险视觉改动，必须能一键回到旧观感：
 * 本组件本身只挂语义类与 data 属性，所有模糊、半透明底色、边光与顶部高光
 * 全部收敛在 `html.glass-on` 之下；关闭实验开关后组件退化为普通容器。
 * 严禁在终端子树及其任何祖先节点上使用本组件。
 */
export function GlassSurface({
  level = 'chrome',
  radius = 1,
  className,
  children,
  ...rest
}: GlassSurfaceProps): React.JSX.Element {
  return (
    <div
      data-glass-level={level}
      data-glass-radius={radius}
      className={cn('glass-surface', className)}
      {...rest}
    >
      {children}
    </div>
  )
}
