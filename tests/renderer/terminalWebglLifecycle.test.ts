import { describe, test, expect, vi } from 'vitest'
import {
  shouldDisposeWebGL,
  shouldMountWebGL,
  disposeWebGLSafely,
  loadAndMountWebGL
} from '@/components/terminal/terminalView/webglLifecycle'
import type { MutableRef } from '@/components/terminal/terminalView/types'

/*
 * WebGL 按需挂载/释放生命周期测试。
 * 直接 import 生产代码中的函数，验证：
 * - 决策逻辑在各种 visible/renderer/font 组合下的正确性
 * - 异步加载的防护机制（cleanup、并发、onContextLoss）
 * - dispose 操作的安全性
 */

type DisposableWebGL = { dispose(): void; onContextLoss(cb: () => void): void }
type MockTerm = { loadAddon: (addon: DisposableWebGL) => void }

function makeMockWebGL(): DisposableWebGL & { _triggerContextLoss: () => void } {
  let lossCb: (() => void) | null = null
  return {
    dispose: vi.fn(),
    onContextLoss: vi.fn((cb) => {
      lossCb = cb
    }),
    _triggerContextLoss() {
      if (lossCb) lossCb()
    }
  }
}

function makeMockTerm(): MockTerm {
  return { loadAddon: vi.fn() }
}

describe('WP4: WebGL 决策逻辑', () => {
  test('visible=false 时应该 dispose（如果有）', () => {
    expect(shouldDisposeWebGL(false, 'webgl', true)).toBe(true)
    expect(shouldDisposeWebGL(false, 'webgl', false)).toBe(false)
  })

  test('renderer=dom 时应该 dispose（如果有）', () => {
    expect(shouldDisposeWebGL(true, 'dom', true)).toBe(true)
    expect(shouldDisposeWebGL(true, 'dom', false)).toBe(false)
  })

  test('visible=true && renderer=webgl && 无实例时不 dispose', () => {
    expect(shouldDisposeWebGL(true, 'webgl', false)).toBe(false)
  })

  test('visible=false 时不应该 mount', () => {
    expect(shouldMountWebGL(false, 'webgl', false, true)).toBe(false)
  })

  test('renderer=dom 时不应该 mount', () => {
    expect(shouldMountWebGL(true, 'dom', false, true)).toBe(false)
  })

  test('已有实例时不应该 mount', () => {
    expect(shouldMountWebGL(true, 'webgl', true, true)).toBe(false)
  })

  test('字体检查未通过时不应该 mount', () => {
    expect(shouldMountWebGL(true, 'webgl', false, false)).toBe(false)
  })

  test('visible=true && renderer=webgl && 无实例 && 字体 OK 时应该 mount', () => {
    expect(shouldMountWebGL(true, 'webgl', false, true)).toBe(true)
  })

  test('renderer=auto 与 webgl 行为一致（都尝试挂载）', () => {
    expect(shouldMountWebGL(true, 'auto', false, true)).toBe(true)
    expect(shouldDisposeWebGL(false, 'auto', true)).toBe(true)
  })
})

describe('WP4: WebGL dispose 安全性', () => {
  test('dispose 时捕获异常不抛出', () => {
    const throwingWebgl = {
      dispose: vi.fn(() => {
        throw new Error('already disposed')
      })
    }
    const webglRef: MutableRef<{ dispose(): void } | null> = { current: throwingWebgl }

    expect(() => disposeWebGLSafely(webglRef)).not.toThrow()
    expect(throwingWebgl.dispose).toHaveBeenCalledOnce()
    expect(webglRef.current).toBeNull()
  })

  test('dispose 后置空 webglRef.current', () => {
    const webgl = makeMockWebGL()
    const webglRef: MutableRef<DisposableWebGL | null> = { current: webgl }

    disposeWebGLSafely(webglRef)

    expect(webgl.dispose).toHaveBeenCalledOnce()
    expect(webglRef.current).toBeNull()
  })

  test('webglRef.current 已为 null 时不操作', () => {
    const webglRef: MutableRef<DisposableWebGL | null> = { current: null }

    expect(() => disposeWebGLSafely(webglRef)).not.toThrow()
    expect(webglRef.current).toBeNull()
  })
})

describe('WP4: WebGL 异步加载与防护', () => {
  test('loader resolve 后调用 term.loadAddon 并挂载', async () => {
    const webgl = makeMockWebGL()
    const term = makeMockTerm()
    const webglRef: MutableRef<DisposableWebGL | null> = { current: null }
    let onLoadedCalled = false

    loadAndMountWebGL(term, webglRef, {
      loader: async () => ({
        WebglAddon: vi.fn(function () {
          return webgl
        }) as unknown as new () => DisposableWebGL
      }),
      isStillValid: () => true,
      onLoaded: () => {
        onLoadedCalled = true
      }
    })

    await vi.waitFor(() => {
      expect(term.loadAddon).toHaveBeenCalledWith(webgl)
    })
    expect(webglRef.current).toBe(webgl)
    expect(onLoadedCalled).toBe(true)
  })

  test('cleanup 后 loader resolve 也不挂载（防竞态泄漏）', async () => {
    const webgl = makeMockWebGL()
    const term = makeMockTerm()
    const webglRef: MutableRef<DisposableWebGL | null> = { current: null }
    let resolveLoader: ((value: { WebglAddon: new () => DisposableWebGL }) => void) | null = null
    const loader = vi.fn(
      () =>
        new Promise<{ WebglAddon: new () => DisposableWebGL }>((resolve) => {
          resolveLoader = resolve
        })
    )

    const cleanup = loadAndMountWebGL(term, webglRef, {
      loader,
      isStillValid: () => true
    })

    cleanup()

    if (resolveLoader) {
      resolveLoader({
        WebglAddon: vi.fn(function () {
          return webgl
        }) as unknown as new () => DisposableWebGL
      })
    }

    await vi.waitFor(() => expect(loader).toHaveBeenCalledOnce())
    await new Promise((r) => setTimeout(r, 50))

    expect(term.loadAddon).not.toHaveBeenCalled()
    expect(webglRef.current).toBeNull()
  })

  test('isStillValid 返回 false 时不挂载（防 term 变化或并发覆盖）', async () => {
    const webgl = makeMockWebGL()
    const term = makeMockTerm()
    const webglRef: MutableRef<DisposableWebGL | null> = { current: null }

    loadAndMountWebGL(term, webglRef, {
      loader: async () => ({
        WebglAddon: vi.fn(function () {
          return webgl
        }) as unknown as new () => DisposableWebGL
      }),
      isStillValid: () => false
    })

    await new Promise((r) => setTimeout(r, 50))

    expect(term.loadAddon).not.toHaveBeenCalled()
    expect(webglRef.current).toBeNull()
  })

  test('onContextLoss 触发时 dispose 并清空引用', async () => {
    const webgl = makeMockWebGL()
    const term = makeMockTerm()
    const webglRef: MutableRef<DisposableWebGL | null> = { current: null }

    loadAndMountWebGL(term, webglRef, {
      loader: async () => ({
        WebglAddon: vi.fn(function () {
          return webgl
        }) as unknown as new () => DisposableWebGL
      }),
      isStillValid: () => true
    })

    await vi.waitFor(() => expect(webglRef.current).toBe(webgl))

    webgl._triggerContextLoss()

    expect(webgl.dispose).toHaveBeenCalledOnce()
    expect(webglRef.current).toBeNull()
  })

  test('loader reject 时不抛错（静默回落）', async () => {
    const term = makeMockTerm()
    const webglRef: MutableRef<DisposableWebGL | null> = { current: null }

    await expect(
      (async () => {
        loadAndMountWebGL(term, webglRef, {
          loader: async () => {
            throw new Error('network error')
          },
          isStillValid: () => true
        })
        await new Promise((r) => setTimeout(r, 50))
      })()
    ).resolves.toBeUndefined()

    expect(term.loadAddon).not.toHaveBeenCalled()
    expect(webglRef.current).toBeNull()
  })

  test('WebglAddon 构造抛错时不影响外层（静默回落）', async () => {
    const term = makeMockTerm()
    const webglRef: MutableRef<DisposableWebGL | null> = { current: null }

    await expect(
      (async () => {
        loadAndMountWebGL(term, webglRef, {
          loader: async () => ({
            WebglAddon: vi.fn(function () {
              throw new Error('no WebGL2 support')
            }) as unknown as new () => DisposableWebGL
          }),
          isStillValid: () => true
        })
        await new Promise((r) => setTimeout(r, 50))
      })()
    ).resolves.toBeUndefined()

    expect(term.loadAddon).not.toHaveBeenCalled()
    expect(webglRef.current).toBeNull()
  })
})
