import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  stepMatchIndex,
  parseGoToLine,
  summarizeSelection,
  clampEditorFontSize,
  translucentLineBg,
  EDITOR_FONT_MIN,
  EDITOR_FONT_MAX
} from '@/lib/editorText'
import {
  findLiteralMatches,
  findLiteralMatchesRaw,
  collectVisibleSearchHighlights,
  collectVisibleSelectionMatches,
  findMatchingBracket,
  SEARCH_HIGHLIGHT_DECO_LIMIT
} from '@/lib/editorSearch'

const ROOT = join(__dirname, '../..')

/*
 * 复刻 scripts/lib/read-module.cjs 的 readModuleSource：
 * 入口文件 + 同名拆分子目录（原名 / 首字母小写 / 去掉 Store 后缀）+ 额外目录，
 * 递归收集 .ts/.tsx/.rs，按真实路径小写去重，按相对路径排序后以 '\n' 拼接。
 */
const DEFAULT_EXTS = new Set(['.ts', '.tsx', '.rs'])

function toPosix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

function addFile(root: string, absFile: string, out: Set<string>, seen: Set<string>): void {
  const realAbs = realpathSync.native(absFile)
  const key = realAbs.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  out.add(toPosix(relative(root, realAbs)))
}

function listDir(absDir: string) {
  try {
    return readdirSync(absDir, { withFileTypes: true })
  } catch {
    return []
  }
}

function walkDir(root: string, absDir: string, exts: Set<string>, out: Set<string>, seen: Set<string>): void {
  const entries = listDir(absDir)
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const full = join(absDir, entry.name)
    if (entry.isDirectory()) {
      walkDir(root, full, exts, out, seen)
    } else if (entry.isFile() && exts.has(extname(entry.name))) {
      addFile(root, full, out, seen)
    }
  }
}

function candidateSplitDirs(relFile: string): string[] {
  const ext = extname(relFile)
  const base = basename(relFile, ext)
  if (!base || base === 'index' || base === 'mod') return []
  const names = new Set<string>([base, base.charAt(0).toLowerCase() + base.slice(1)])
  if (base.endsWith('Store') && base.length > 5) {
    const stripped = base.slice(0, -5)
    names.add(stripped.charAt(0).toLowerCase() + stripped.slice(1))
  }
  return Array.from(names).map((name) => join(dirname(relFile), name))
}

function collectModuleFiles(root: string, relFile: string, extraDirs: string[] = []): string[] {
  const out = new Set<string>()
  const seen = new Set<string>()
  const exts = extname(relFile) === '.rs' ? new Set(['.rs']) : DEFAULT_EXTS

  const primaryAbs = resolve(root, relFile)
  if (existsSync(primaryAbs)) {
    const st = statSync(primaryAbs)
    if (st.isFile()) addFile(root, primaryAbs, out, seen)
    else if (st.isDirectory()) walkDir(root, primaryAbs, exts, out, seen)
  }

  // 大文件拆分后，原入口文件可能只剩壳或转为同名子目录，按约定自动并入子模块
  for (const cand of candidateSplitDirs(relFile)) {
    const candAbs = resolve(root, cand)
    if (existsSync(candAbs) && statSync(candAbs).isDirectory()) {
      walkDir(root, candAbs, exts, out, seen)
    }
  }

  for (const extra of extraDirs) {
    const extraAbs = resolve(root, extra)
    if (!existsSync(extraAbs)) continue
    const st = statSync(extraAbs)
    if (st.isFile()) addFile(root, extraAbs, out, seen)
    else if (st.isDirectory()) walkDir(root, extraAbs, DEFAULT_EXTS, out, seen)
  }

  return Array.from(out).sort()
}

function readModuleSource(root: string, relFile: string, extraDirs: string[] = []): string {
  const files = collectModuleFiles(root, relFile, extraDirs)
  if (files.length === 0) {
    throw new Error(`readModuleSource: 找不到模块或目录 ${relFile}`)
  }
  return files.map((file) => readFileSync(resolve(root, file), 'utf8')).join('\n')
}

// 与 scripts/verify-remote-editor.cjs 顶部逐项一致的源码读取
const EDITOR_SRC = readModuleSource(ROOT, 'src/renderer/src/components/files/RemoteEditor.tsx')
const STORE_SRC = readModuleSource(ROOT, 'src/renderer/src/stores/sftpStore.ts')
const TAB_SRC = readModuleSource(ROOT, 'src/renderer/src/components/layout/TabBar.tsx')
const MAIN_SRC = readModuleSource(ROOT, 'src/renderer/src/components/layout/MainWorkspace.tsx')
const WORKER_SRC = readFileSync(join(ROOT, 'src/renderer/src/workers/editorSearch.worker.ts'), 'utf8')
const MANAGER_SRC = readModuleSource(ROOT, 'src/main/ssh/sftpManager.ts', ['src/main/ssh/sftp'])
const MAIN_ENTRY_SRC = readModuleSource(ROOT, 'src/main/index.ts', ['src/main/bootstrap'])
const SESSION_SRC = readModuleSource(ROOT, 'src/main/ssh/sessionManager.ts', ['src/main/ssh/session'])

describe('remoteEditor', () => {
  describe('static assertions', () => {
    it('编辑器使用 CodeMirror EditorState / EditorView', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/EditorState\.create\s*\(/)
      expect(src).toMatch(/new EditorView\s*\(/)
    })

    it('编辑器启用行号与 updateListener', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/lineNumbers\s*\(/)
      expect(src).toMatch(/EditorView\.updateListener/)
    })

    it('编辑器不再使用 textarea', () => {
      const src = EDITOR_SRC
      expect(src).not.toMatch(/<textarea/)
    })

    it('React 不持有逐字符文本状态', () => {
      const src = EDITOR_SRC
      expect(src).not.toMatch(/setText\s*\(/)
      expect(src).not.toMatch(/value=\{text\}/)
    })

    it('保存路径才把文档转成字符串', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/saveEditor\(snapshot\.sliceDoc\(\)/)
    })

    it('保留原始换行符（CRLF 文件保存后不变 LF）', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/EditorState\.lineSeparator\.of/)
    })

    it('输出高亮只扫描 viewport', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/view\.visibleRanges/)
      expect(src).toMatch(/matchRule\(rules, stripAnsi\(probe\)\)/)
    })

    it('大文件查找走 Web Worker（快照 + indexOf）', () => {
      const editorSrc = EDITOR_SRC
      const workerSrc = WORKER_SRC
      expect(editorSrc).toMatch(/new Worker\(/)
      expect(editorSrc).toMatch(/findLiteralMatches/)
      expect(workerSrc).toMatch(/postMessage/)
    })

    it('大文件走「首屏优先」的流式读取', () => {
      const storeSrc = STORE_SRC
      const editorSrc = EDITOR_SRC
      const managerSrc = MANAGER_SRC
      expect(storeSrc).toMatch(/beginReadText/)
      expect(editorSrc).toMatch(/readTextChunk/)
      expect(managerSrc).toMatch(/EDIT_STREAM_FIRST/)
      expect(managerSrc).toMatch(/readNextText/)
    })

    it('流式读取按 32KB 分片并行补读（不把 20MB 串行成几百次 RTT）', () => {
      const src = MANAGER_SRC
      expect(src).toMatch(/EDIT_READ_CONCURRENCY/)
      expect(src).toMatch(/readRemoteRangePipelined/)
      expect(src).toMatch(/readRemoteRangePipelined\(sftp, handle, firstLength, 0\)/)
    })

    it('后台追加不触发脏标记/撤销历史', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/Annotation\.define/)
      expect(src).toMatch(/remoteAppend\.of\(true\)/)
      expect(src).toMatch(/tr\.annotation\(remoteAppend\)/)
    })

    it('载入中禁止保存，避免把半截内容写回远端', () => {
      const editorSrc = EDITOR_SRC
      const storeSrc = STORE_SRC
      expect(editorSrc).toMatch(/loadingRef\.current/)
      expect(editorSrc).toMatch(/editor\.partialReadonly/)
      expect(storeSrc).toMatch(/editing\.loading/)
    })

    it('编辑器标记为文件标签页而不是弹窗', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/data-editor-pane/)
      expect(src).not.toMatch(/modal-overlay/)
    })

    it('sftpStore 暴露编辑器标签状态', () => {
      const src = STORE_SRC
      // 多标签模型：按 key 存文档 + 激活 key；editing/editorDirty 只作为兼容镜像保留
      expect(src).toMatch(/editorsByKey:\s*Record<string,\s*RemoteEditing>/)
      expect(src).toMatch(/activeEditorKey:\s*string\s*\|\s*null/)
      expect(src).toMatch(/editorDirty:\s*Boolean\(editing\?\.dirty\)/)
    })

    it('打开文件后文件管理面板让位', () => {
      const src = STORE_SRC
      const from = src.indexOf('openEditor: async')
      const body = src.slice(from, src.indexOf('closeEditor:', from))
      expect(body).toMatch(/editorsByKey:\s*(?:\{\s*\.\.\.s\.editorsByKey,\s*\[key\]:\s*newEditor\s*\}|nextByKey)/)
      expect(body).toMatch(/nextByKey\[key\]\s*=\s*newEditor|\[\s*key\s*\]:\s*newEditor/)
      expect(body).toMatch(/activeEditorKey:\s*key/)
      expect(body).toMatch(/open:\s*false/)
    })

    it('未保存时打开其他文件先挂起，不静默覆盖当前文档', () => {
      const src = STORE_SRC
      expect(src).toMatch(/pendingEditorOpen:\s*\{\s*sessionId,\s*path\s*\}/)
      expect(src).toMatch(/get\(\)\.editorDirty/)
      expect(src).toMatch(/confirmPendingEditorOpen/)
    })

    it('从文件标签关闭时先激活编辑器，确认条不会显示在隐藏区域', () => {
      const src = STORE_SRC
      expect(src).toMatch(
        /requestCloseEditorTab:\s*\(key\)\s*=>[\s\S]{0,400}?activeEditorKey:\s*targetKey[\s\S]{0,120}?editorCloseRequest:\s*s\.editorCloseRequest\s*\+\s*1/
      )
      // 旧入口只做委托，不能另起一套绕过脏检查的关闭逻辑
      expect(src).toMatch(/requestCloseEditor:\s*\(\)\s*=>\s*get\(\)\.requestCloseEditorTab\(\)/)
    })

    it('标题栏渲染编辑器文件标签', () => {
      const src = TAB_SRC
      expect(src).toMatch(/data-tab-id="__editor__"/)
      // 每个标签按自己的文档显示未保存圆点，而不是共用一个全局脏标
      expect(src).toMatch(/const editor = editorsByKey\[key\]/)
      expect(src).toMatch(/const dirty = editor\.dirty === true/)
      expect(src).toMatch(/files\.ui\.editor\.unsaved/)
    })

    it('主工作区挂载常驻编辑器并隐藏终端而不卸载', () => {
      const src = MAIN_SRC
      expect(src).toMatch(/<RemoteEditor/)
      // 文件标签在前台：终端容器只 hidden、TerminalView visible=false，不卸载
      expect(src).toMatch(/showingFileTab && 'hidden'/)
      expect(src).toMatch(/isVisibleAndActive:\s*visible && shown && !showingFileTab/)
      // 旧的 z-10 覆盖层已移除
      expect(src).not.toMatch(/absolute inset-0 z-10/)
    })

    it('打开文件的两段式反馈：0ms openingEditor + 180ms slow 阈值', () => {
      const src = STORE_SRC
      expect(src).toMatch(/openingEditor:\s*\{\s*sessionId:\s*string;\s*path:\s*string;\s*slow:\s*boolean\s*\}/)
      expect(src).toMatch(/OPEN_EDITOR_SLOW_MS\s*=\s*180/)
      expect(src).toMatch(/openingEditor:\s*\{\s*sessionId,\s*path,\s*slow:\s*false\s*\}/)
    })

    it('取消打开：递增 seq 并清占位，迟到读取走 cancelReadText', () => {
      const storeSrc = STORE_SRC
      const mainSrc = MAIN_SRC
      expect(storeSrc).toMatch(/cancelOpeningEditor:\s*\(\)\s*=>[\s\S]{0,220}?openEditorSeq:\s*s\.openEditorSeq\s*\+\s*1[\s\S]{0,80}?openingEditor:\s*null/)
      expect(mainSrc).toMatch(/cancelOpeningEditor/)
    })

    it('主工作区仅在 slow 时显示打开占位，标签条有首开占位', () => {
      const mainSrc = MAIN_SRC
      const tabSrc = TAB_SRC
      expect(mainSrc).toMatch(/openingEditor\?\.slow/)
      expect(mainSrc).toMatch(/files\.ui\.openingFile/)
      expect(tabSrc).toMatch(/data-tab-id="__editor_opening__"/)
      expect(tabSrc).toMatch(/!editing && openingEditor\?\.slow/)
    })

    it('sftpStore.saveEditor 支持 close 可选参数以原地保存', () => {
      const src = STORE_SRC
      expect(src).toMatch(/close\?:\s*boolean/)
    })

    it('超长单行高亮先截断，避免滚动时反复扫描整行', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/HIGHLIGHT_LINE_MAX/)
      expect(src).toMatch(/line\.text\.slice\(0, HIGHLIGHT_LINE_MAX\)/)
    })

    it('搜索命中在视口内挂出 CodeMirror Decoration.mark 高亮并区分当前命中', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/searchHighlightExtension/)
      expect(src).toMatch(/Decoration\.mark\(\s*\{\s*class:\s*'cm-searchMatch'\s*\}\s*\)/)
      expect(src).toMatch(/cm-searchMatch-selected/)
      expect(src).toMatch(/collectVisibleSearchHighlights/)
    })

    it('搜索高亮样式使用 --c-* 主题变量', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/\.cm-searchMatch/)
      expect(src).toMatch(/\.cm-searchMatch\.cm-searchMatch-selected/)
      expect(src).toMatch(/rgb\(var\(--c-warning\)/)
      expect(src).toMatch(/rgb\(var\(--c-accent\)\)/)
    })

    it('活动行与日志高亮使用半透明背景且完整覆写选区层，避免选区被遮挡', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/\.cm-activeLine['"]:\s*\{\s*backgroundColor:\s*'rgb\(var\(--c-accent\)\s*\/\s*0\.\d+\)'/)
      expect(src).toMatch(/&\.cm-focused > \.cm-scroller > \.cm-selectionLayer \.cm-selectionBackground/)
      expect(src).toMatch(/translucentLineBg\(rule\.background\)/)
    })

    it('支持选中词同屏高亮与括号配对高亮', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/selectionMatchExtension/)
      expect(src).toMatch(/cm-selectionMatch/)
      expect(src).toMatch(/bracketMatchExtension/)
      expect(src).toMatch(/cm-bracketMatch/)
    })

    it('支持自动换行、跳转行、多光标与 F3 查找', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/EditorView\.lineWrapping/)
      expect(src).toMatch(/EditorState\.allowMultipleSelections\.of\(true\)/)
      expect(src).toMatch(/selectNextOccurrence/)
      expect(src).toMatch(/data-editor-goto-bar/)
      expect(src).toMatch(/e\.key === 'F3'/)
    })

    it('右键菜单与复制路径统一走 window.api.clip 桥（禁止 navigator.clipboard）', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/data-editor-context-menu/)
      expect(src).toMatch(/window\.api\.clip\.write/)
      expect(src).toMatch(/window\.api\.clip\.read/)
      expect(src).not.toMatch(/navigator\.clipboard/)
    })

    it('状态栏展示选区统计与换行符，且撤销回保存点可清脏标', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/data-editor-selection/)
      expect(src).toMatch(/data-editor-eol/)
      expect(src).toMatch(/isolateHistory\.of\('full'\)/)
      expect(src).toMatch(/savedDocRef\.current\?\.eq\(update\.state\.doc\)/)
    })

    it('编辑器面板输出流模式与回退原因诊断属性', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/data-editor-read-mode/)
      expect(src).toMatch(/data-editor-fallback-reason/)
    })

    it('大文件流式拉取期间跳过后台延迟探针，关闭编辑器作废在途请求', () => {
      const mainEntry = MAIN_ENTRY_SRC
      const session = SESSION_SRC
      const storeSrc = STORE_SRC
      expect(mainEntry).toMatch(/setProbeBusyChecker\(\s*\(sessionId\)\s*=>\s*sftpManager\.hasActiveReadStream\(sessionId\)\s*\)/)
      expect(session).toMatch(/(?:this\.probeBusyChecker|ctx\.getProbeBusyChecker\(\))\?\.\(record\.id\)/)
      expect(storeSrc).toMatch(/openEditorSeq:\s*s\.openEditorSeq\s*\+\s*1/)
    })

    it('内置编辑器在视口/内容/几何变化及切回前台后回收 CodeMirror 横向宽度锁死并隔离屏幕外长行', () => {
      const src = EDITOR_SRC
      expect(src).toMatch(/horizontalExtentExtension\s*\(\)/)
      expect(src).toMatch(/syncHorizontalExtentEffect/)
      expect(src).toMatch(/buildOffscreenDecorations/)
      expect(src).toMatch(/\.cm-hscroll-offscreen/)
      expect(src).toMatch(/contain:\s*'inline-size'/)
      expect(src).toMatch(/docView\.minWidth\s*=\s*0/)
      expect(src).toMatch(/docView\.minWidthFrom\s*=\s*0/)
      expect(src).toMatch(/docView\.minWidthTo\s*=\s*0/)
      expect(src).toMatch(/view\.contentDOM\.style\.flexBasis\s*=\s*''/)
      expect(src).toMatch(/update\.docChanged/)
    })
  })

  describe('stepMatchIndex', () => {
    const matches = [
      { start: 0, end: 3 },
      { start: 8, end: 11 },
      { start: 12, end: 15 }
    ]

    it('从偏移 1 找下一个 -> 第 2 处（index 1）', () => {
      expect(stepMatchIndex(matches, 1, 'next')).toBe(1)
    })

    it('从末尾找下一个 -> 绕回 index 0', () => {
      expect(stepMatchIndex(matches, 15, 'next')).toBe(0)
    })

    it('从偏移 0 找上一个 -> 绕回最后一处（index 2）', () => {
      expect(stepMatchIndex(matches, 0, 'prev')).toBe(2)
    })

    it('从偏移 10 找上一个 -> index 1', () => {
      expect(stepMatchIndex(matches, 10, 'prev')).toBe(1)
    })

    it('空匹配返回 -1', () => {
      expect(stepMatchIndex([], 0, 'next')).toBe(-1)
    })
  })

  describe('findLiteralMatches', () => {
    it('字面量查找忽略大小写命中 3 处', () => {
      const result = findLiteralMatches('Foo bar foo FOO', 'foo', false, 10)
      expect(result.positions.length).toBe(6)
      expect(result.positions[0]).toBe(0)
      expect(result.positions[4]).toBe(12)
    })

    it('字面量查找区分大小写只命中 1 处', () => {
      const result = findLiteralMatches('Foo bar foo FOO', 'foo', true, 10)
      expect(result.positions.length).toBe(2)
      expect(result.positions[0]).toBe(8)
    })

    it('查找上限会标记 truncated', () => {
      const result = findLiteralMatchesRaw('aaaa', 'aa', 1)
      expect(result.truncated).toBe(true)
      expect(result.positions.length).toBe(2)
    })
  })

  describe('collectVisibleSearchHighlights', () => {
    const sampleDoc = 'line0 09\nline1 09 foo 09\nline2 bar\nline3 09'
    const sliceDoc = (from: number, to: number): string => sampleDoc.slice(from, to)

    it('视口高亮仅收集可视区命中并标记当前激活项', () => {
      const visible = collectVisibleSearchHighlights(
        sliceDoc,
        sampleDoc.length,
        [{ from: 9, to: 24 }],
        '09',
        false,
        { start: 15, end: 17 }
      )
      expect(visible.length).toBe(2)
      expect(visible[0]).toEqual({ from: 15, to: 17, active: true })
      expect(visible[1]).toEqual({ from: 22, to: 24, active: false })
    })

    it('视口边界截断匹配词时向前/向后补齐不漏染', () => {
      const crossEdge = collectVisibleSearchHighlights(
        sliceDoc,
        sampleDoc.length,
        [{ from: 7, to: 16 }],
        '09',
        false,
        null
      )
      expect(crossEdge.some(r => r.from === 6 && r.to === 8)).toBe(true)
      expect(crossEdge.some(r => r.from === 15 && r.to === 17)).toBe(true)
    })

    it('极端单字符查询受视口装饰上限保护且仍保留当前激活命中', () => {
      const dense = 'a'.repeat(SEARCH_HIGHLIGHT_DECO_LIMIT + 500)
      const denseActive = { start: dense.length - 1, end: dense.length }
      const cappedDeco = collectVisibleSearchHighlights(
        (from, to) => dense.slice(from, to),
        dense.length,
        [{ from: 0, to: dense.length }],
        'a',
        true,
        denseActive
      )
      expect(cappedDeco.length).toBeLessThanOrEqual(SEARCH_HIGHLIGHT_DECO_LIMIT + 1)
      expect(cappedDeco.some(r => r.active && r.from === denseActive.start && r.to === denseActive.end)).toBe(true)
    })

    it('空查询不产生任何搜索高亮', () => {
      const cleared = collectVisibleSearchHighlights(
        sliceDoc,
        sampleDoc.length,
        [{ from: 0, to: sampleDoc.length }],
        '',
        false,
        { start: 6, end: 8 }
      )
      expect(cleared.length).toBe(0)
    })
  })

  describe('collectVisibleSelectionMatches', () => {
    const sampleDoc = 'line0 09\nline1 09 foo 09\nline2 bar\nline3 09'
    const sliceDoc = (from: number, to: number): string => sampleDoc.slice(from, to)

    it('选中词同屏高亮标出其余 3 处并排除主选区自身', () => {
      const selHits = collectVisibleSelectionMatches(
        sliceDoc,
        sampleDoc.length,
        [{ from: 0, to: sampleDoc.length }],
        '09',
        6,
        8
      )
      expect(selHits.length).toBe(3)
      expect(selHits.some(h => h.from === 6 && h.to === 8)).toBe(false)
    })

    it('单字符或跨行选区不触发同屏高亮', () => {
      const single = collectVisibleSelectionMatches(
        sliceDoc,
        sampleDoc.length,
        [{ from: 0, to: sampleDoc.length }],
        '0',
        6,
        7
      )
      expect(single.length).toBe(0)

      const multiline = collectVisibleSelectionMatches(
        sliceDoc,
        sampleDoc.length,
        [{ from: 0, to: sampleDoc.length }],
        '09\nline1',
        6,
        14
      )
      expect(multiline.length).toBe(0)
    })
  })

  describe('findMatchingBracket', () => {
    const bracketDoc = 'fn({a: [1, (2 + 3)]})'
    const bSlice = (f: number, t: number): string => bracketDoc.slice(f, t)

    it('括号配对正确匹配嵌套花括号与光标左侧右括号', () => {
      const b1 = findMatchingBracket(bSlice, bracketDoc.length, 3)
      const b2 = findMatchingBracket(bSlice, bracketDoc.length, bracketDoc.length)
      expect(b1).toEqual({ open: 3, close: 19 })
      expect(b2).toEqual({ open: 2, close: 20 })
    })
  })

  describe('parseGoToLine', () => {
    it('跳转到行支持行号、行:列与越界钳位', () => {
      expect(parseGoToLine('42', 100)).toEqual({ line: 42, col: 1 })
      expect(parseGoToLine('42:18', 100)).toEqual({ line: 42, col: 18 })
      expect(parseGoToLine('999', 100)).toEqual({ line: 100, col: 1 })
      expect(parseGoToLine('abc', 100)).toBeNull()
    })
  })

  describe('summarizeSelection', () => {
    it('选区汇总正确统计字符数、行数与多光标数', () => {
      const sumMulti = summarizeSelection(
        [
          { from: 0, to: 5 },
          { from: 20, to: 26 }
        ],
        (pos) => Math.floor(pos / 10) + 1
      )
      expect(sumMulti).toEqual({ chars: 11, lines: 2, cursors: 2 })
    })

    it('超大跨行选区 O(1) 估算行数不卡死', () => {
      const sumHuge = summarizeSelection([{ from: 0, to: 50000 }], (pos) => (pos === 0 ? 1 : 2000))
      expect(sumHuge).toEqual({ chars: 50000, lines: 2000, cursors: 1 })
    })
  })

  describe('font and color', () => {
    it('字号缩放钳位在合法区间', () => {
      expect(clampEditorFontSize(4)).toBe(EDITOR_FONT_MIN)
      expect(clampEditorFontSize(40)).toBe(EDITOR_FONT_MAX)
    })

    it('日志行背景 hex 转为半透明 rgba 不遮挡底层选区', () => {
      expect(translucentLineBg('#4a1d1d', 0.28)).toBe('rgba(74, 29, 29, 0.28)')
    })
  })
})

