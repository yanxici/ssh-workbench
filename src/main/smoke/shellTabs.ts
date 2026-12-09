import type { SmokeContext } from './context'

export async function runShellTabsProbes(ctx: SmokeContext): Promise<Record<string, unknown>> {
  const { win, shoot, settle } = ctx

  /*
   * 外壳几何断言：新版五段结构。
   * 规范把尺寸写死了（标题栏 36 / 活动栏 44 / 侧栏 280 / 状态栏 26），
   * 这类数值最容易在后续改动里被悄悄带偏，所以直接量 getBoundingClientRect。
   *
   * 品牌色的约束在 P2 里变过一次：旧版要求「整条标题栏是品牌绿底」，
   * 现在绿色降级为「点」（Logo 徽标 / 激活标签顶线 / 活动栏指示条），
   * 所以这里不再断言「只有 titlebar 是绿底」，改为统计绿色底的元素数量，
   * 断言它 **不为 0 也不是整条标题栏** —— 绿色仍在用，但不再当大面使用。
   */
  const shellProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const rect = (sel) => {
        const el = document.querySelector(sel)
        if (!el) return null
        const b = el.getBoundingClientRect()
        return { w: Math.round(b.width), h: Math.round(b.height) }
      }
      const titlebar = document.querySelector('header.titlebar')
      const bg = titlebar ? getComputedStyle(titlebar).backgroundColor : ''
      /*
       * 数一下页面里有几个元素用了品牌绿做不透明背景。
       *
       * P2 之后判据变了：旧版期望「恰好 1 个（标题栏）」，现在标题栏是
       * 中性面板底，绿色只出现在徽标/指示线这类小面积元素上 ——
       * 所以「> 0 且不包含 header.titlebar」才是正确判据。
       * 只看 backgroundColor 不看渐变/边框，避免把 ::before 的指示条算进来。
       */
      const brandRaw = getComputedStyle(document.documentElement)
        .getPropertyValue('--c-brand')
        .trim()
      const brandRgb = brandRaw ? 'rgb(' + brandRaw.split(/\\s+/).join(', ') + ')' : ''
      const brandBg = [...document.querySelectorAll('*')].filter((el) => {
        const c = getComputedStyle(el).backgroundColor
        return brandRgb !== '' && c === brandRgb
      })
      const titlebarIsBrand = titlebar
        ? brandRgb !== '' && getComputedStyle(titlebar).backgroundColor === brandRgb
        : false
      return {
        titlebar: rect('header.titlebar'),
        activitybar: rect('nav[aria-label="活动栏"]'),
        sidebar: rect('aside[aria-label="侧边栏"]'),
        statusbar: rect('footer.statusbar'),
        main: rect('main'),
        titlebarBg: bg,
        titlebarIsBrand,
        brandBgCount: brandBg.length,
        brandBgTags: brandBg.map((el) => el.tagName + '.' + (el.className || '').slice(0, 24)),
        /*
         * 主题落点：外壳换代后默认应是浅色 + vscode 配色
         * （app #ffffff / panel #f8f9fa）。老配置靠 migrateShell 一次性迁过来，
         * 这里把实际计算值抓出来，避免「改了默认值却没生效」这类静默失败。
         */
        themeClass: document.documentElement.className,
        appBg: getComputedStyle(document.documentElement).getPropertyValue('--c-app').trim(),
        mainBg: (() => {
          const m = document.querySelector('main')
          return m ? getComputedStyle(m).backgroundColor : ''
        })(),
        sidebarBg: (() => {
          const a = document.querySelector('aside[aria-label="侧边栏"]')
          return a ? getComputedStyle(a).backgroundColor : ''
        })()
      }
    })()
  `)) as Record<string, unknown>

  /*
   * 先造 3 个假标签再量。
   * 冒烟环境没有 SSH 服务器，标签栏本来是空的 —— 而「标签在绿栏里不满格」
   * 只有有标签时才量得出来（空标签栏的 stripH 也可能恰好是 36）。
   *
   * 造 14 个：满高只看 3 个就够，但横向滚动要溢出才看得见（每个标签 128~220px），
   * 3 个撑不满一行，滚动条根本不会出现，`tabsScrollProbe` 就量不到东西。
   */
  await win.webContents.executeJavaScript(`
    (() => {
      const t = window.__lazy_test
      if (t && typeof t.seedTabs === 'function') t.seedTabs(14)
    })()
  `)
  await settle(250)

  /*
   * 标签页「满格」断言。
   *
   * 用户反馈：「连接在标题绿色栏不满格显示，看着好难受」。
   * 根因是 TabBar 根容器缺 `h-full` —— 它是块级 flex 容器，height 默认 auto，
   * 只有内容高度（≈28px），而标题栏是 36px，于是标签上下各留一条缝，
   * 视觉上把标题栏切成三条横向色带。
   *
   * 判据：标签条自身的 top 必须贴着标题栏 top（stripGapTop === 0）、
   * 高度必须撑满 36（stripH === barH）、每个标签也是同样高度。
   * 只量标签不够 —— 容器没满时标签会被拉伸到容器高度，看上去「高度对」，
   * 但上下仍露缝，所以 strip 的两个值才是主判据。
   *
   * 注意这里从来没有硬编码 36/44：barH 是现量的，断言用的是
   * stripH === barH 这种相对判据，改外壳高度不需要回来改数字 ——
   * 只有上面的注释里的数字需要跟着更新。
   */
  const tabStripProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const bar = document.querySelector('header.titlebar')
      if (!bar) return { found: false }
      const barRect = bar.getBoundingClientRect()
      const strip = bar.querySelector('[data-tab-strip]')
      const stripRect = strip ? strip.getBoundingClientRect() : null
      const tabs = [...bar.querySelectorAll('[data-tab-id]')]
      return {
        found: true,
        barH: Math.round(barRect.height),
        stripH: stripRect ? Math.round(stripRect.height) : -1,
        stripGapTop: stripRect ? Math.round(stripRect.top - barRect.top) : -1,
        tabCount: tabs.length,
        tabH: tabs.length ? Math.round(tabs[0].getBoundingClientRect().height) : -1,
        tabGapTop: tabs.length
          ? Math.round(tabs[0].getBoundingClientRect().top - barRect.top)
          : -1
      }
    })()
  `)) as Record<string, unknown>
  /* 有标签的状态单独拍一张：这张图就是「标签是否满格」的直接证据 */
  const tabStripShot = await shoot('smoke-shot-tabs.png')

  /*
   * 标签条横向滚动探针。
   *
   * 用户反馈：「多会话连接后，绿色标题栏上方的滚动条无法使用」。
   * 两个根因，各自都有可测量的痕迹：
   * 1) 滚动容器带 `-webkit-app-region: drag`，滚动条收不到鼠标事件 →
   *    断言容器的 computed `-webkit-app-region` 必须是 `no-drag`；
   * 2) 原生横向滚动条要占 8px 高，标签就不满高 →
   *    断言 strip 的 clientHeight - offsetHeight === 0（没有横向滚动条占位），
   *    且 strip 的 scrollWidth > clientWidth（确实溢出，滚动能力还在），
   *    并且存在自绘的 .tabs-scrollbar-thumb。
   * 再真的拖一把：把滑块往右推 120px，看 scrollLeft 是否跟上了。
   */
  const tabsScrollProbe = (await win.webContents.executeJavaScript(`
    (async () => {
      const bar = document.querySelector('header.titlebar')
      const strip = bar ? bar.querySelector('[data-tab-strip]') : null
      if (!strip) return { found: false }
      const appRegion = getComputedStyle(strip).getPropertyValue('-webkit-app-region').trim()
      const nativeBarH = strip.offsetHeight - strip.clientHeight
      const overflow = strip.scrollWidth - strip.clientWidth
      let thumb = document.querySelector('.tabs-scrollbar-thumb')
      const thumbBefore = thumb ? thumb.getBoundingClientRect() : null
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      let scrolled = 0
      if (thumb && overflow > 0) {
        const startX = thumbBefore.left + thumbBefore.width / 2
        const startY = thumbBefore.top + thumbBefore.height / 2
        const opts = (x) => ({
          bubbles: true, cancelable: true, clientX: x, clientY: startY, button: 0, buttons: 1
        })
        const down = new MouseEvent('mousedown', opts(startX))
        const el = thumb
        el.dispatchEvent(down)
        for (const dx of [30, 60, 90, 120]) {
          window.dispatchEvent(new MouseEvent('mousemove', opts(startX + dx)))
          await wait(16)
        }
        window.dispatchEvent(new MouseEvent('mouseup', opts(startX + 120)))
        await wait(60)
        scrolled = strip.scrollLeft
      }
      /*
       * 滚轮：先归零，再竖着滚 3×120px。
       * 标签条没有竖向可滚内容，竖滚轮必须被翻译成横向位移 ——
       * 这是「只能用滚轮、拖不动」这类半残状态的反向验证。
       * 顺带记 defaultPrevented：没锁住的话页面会被带着一起滚。
       */
      let wheeled = -1
      let wheelPrevented = false
      if (overflow > 0) {
        strip.scrollLeft = 0
        await wait(30)
        for (let i = 0; i < 3; i++) {
          const ev = new WheelEvent('wheel', {
            bubbles: true, cancelable: true, deltaY: 120, deltaX: 0
          })
          strip.dispatchEvent(ev)
          if (ev.defaultPrevented) wheelPrevented = true
          await wait(24)
        }
        await wait(40)
        wheeled = Math.round(strip.scrollLeft)
      }
      thumb = document.querySelector('.tabs-scrollbar-thumb')
      const thumbAfter = thumb ? thumb.getBoundingClientRect() : null
      return {
        found: true,
        appRegion,
        nativeBarH,
        overflow,
        tabCount: strip.querySelectorAll('[data-tab-id]').length,
        hasThumb: !!thumb,
        thumbW: thumbBefore ? Math.round(thumbBefore.width) : -1,
        thumbMoved: thumbBefore && thumbAfter ? Math.round(thumbAfter.left - thumbBefore.left) : -1,
        scrolled: Math.round(scrolled),
        wheeled,
        wheelPrevented
      }
    })()
  `)) as Record<string, unknown>
  const tabsScrollShot = await shoot('smoke-shot-tabs-scroll.png')

  /*
   * 视觉约束断言（规范里的硬性禁止项）：
   * 1) 不许任何 backdrop-filter —— 终端在 canvas 上逐帧重绘，上层毛玻璃会掉帧，
   *    Windows 上还会有「关掉浮层后整窗发虚」的合成器残留；
   * 2) 过渡时长不许超过 150ms，也不许用 transition-all（会把布局属性也带上）；
   * 3) 不许用 transform 缩放动画（规范明确禁止）。
   */
  const visualProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const all = [...document.querySelectorAll('*')]
      const blurred = all.filter((el) => {
        const s = getComputedStyle(el)
        return s.backdropFilter && s.backdropFilter !== 'none'
      })
      const longTransitions = all
        .map((el) => getComputedStyle(el))
        .filter((s) => {
          const d = s.transitionDuration
          if (!d || d === '0s') return false
          return d.split(',').some((p) => parseFloat(p) > 0.15)
        })
      /*
       * transition-property 的计算值默认就是 all，所以只数 property 会把
       * 上千个没设置过渡的元素也统计进来。必须同时要求 duration > 0。
       */
      const allTransition = all.filter((el) => {
        const s = getComputedStyle(el)
        if (!s.transitionDuration || s.transitionDuration === '0s') return false
        return s.transitionProperty
          .split(',')
          .some((p) => p.trim() === 'all')
      })
      const animated = all.filter((el) => {
        const s = getComputedStyle(el)
        const a = s.animationName
        return a && a !== 'none' && s.animationDuration !== '0s'
      })
      return {
        blurCount: blurred.length,
        longTransitionCount: longTransitions.length,
        transitionAllCount: allTransition.length,
        transitionAllTags: allTransition
          .slice(0, 8)
          .map((el) => el.tagName + '.' + String(el.className || '').slice(0, 30)),
        animatedCount: animated.length,
        animatedNames: animated.map((el) => getComputedStyle(el).animationName)
      }
    })()
  `)) as Record<string, unknown>

  return {
    shellProbe,
    tabStripProbe,
    tabStripShot,
    tabsScrollProbe,
    tabsScrollShot,
    visualProbe
  }
}
