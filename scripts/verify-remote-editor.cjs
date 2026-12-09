/**
 * 内置远程编辑器回归（CodeMirror 6 版）。
 *
 * 旧版是 textarea + 每次输入整串扫描；这套断言专门守住性能改造不能退回：
 *   1. 文档必须交给 CodeMirror Text rope，React 不持有逐字符状态；
 *   2. 高亮只扫描 viewport，不能打开时遍历整篇 20MB；
 *   3. 保存时才 doc.toString()，并保留原始换行符；
 *   4. 编辑器作为主工作区文件标签存在，切回终端不卸载；
 *   5. 查找结果的循环定位仍然正确。
 *
 * 用法：node scripts/verify-remote-editor.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tsc-verify')
fs.mkdirSync(OUT, { recursive: true })

let failed = 0
function check(name, ok, extra) {
  if (ok) console.log(`  ok   ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`)
  }
}

async function main() {
  const editorSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/components/files/RemoteEditor.tsx'),
    'utf8'
  )
  const storeSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/stores/sftpStore.ts'),
    'utf8'
  )
  const tabSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/components/layout/TabBar.tsx'),
    'utf8'
  )
  const mainSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/components/layout/MainWorkspace.tsx'),
    'utf8'
  )
  const workerSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/workers/editorSearch.worker.ts'),
    'utf8'
  )
  const managerSrc = fs.readFileSync(
    path.join(ROOT, 'src/main/ssh/sftpManager.ts'),
    'utf8'
  )
  const mainEntrySrc = fs.readFileSync(path.join(ROOT, 'src/main/index.ts'), 'utf8')
  const sessionSrc = fs.readFileSync(
    path.join(ROOT, 'src/main/ssh/sessionManager.ts'),
    'utf8'
  )

  check(
    '编辑器使用 CodeMirror EditorState / EditorView',
    /EditorState\.create\s*\(/.test(editorSrc) && /new EditorView\s*\(/.test(editorSrc)
  )
  check(
    '编辑器启用行号与 updateListener',
    /lineNumbers\s*\(/.test(editorSrc) && /EditorView\.updateListener/.test(editorSrc)
  )
  check('编辑器不再使用 textarea', !/<textarea/.test(editorSrc))
  check(
    'React 不持有逐字符文本状态',
    !/setText\s*\(/.test(editorSrc) && !/value=\{text\}/.test(editorSrc)
  )
  check(
    '保存路径才把文档转成字符串',
    /saveEditor\(snapshot\.sliceDoc\(\)/.test(editorSrc)
  )
  check(
    '保留原始换行符（CRLF 文件保存后不变 LF）',
    /EditorState\.lineSeparator\.of/.test(editorSrc)
  )
  check(
    '输出高亮只扫描 viewport',
    /view\.visibleRanges/.test(editorSrc) &&
      /matchRule\(rules, stripAnsi\(probe\)\)/.test(editorSrc)
  )
  check(
    '大文件查找走 Web Worker（快照 + indexOf）',
    /new Worker\(/.test(editorSrc) && /findLiteralMatches/.test(editorSrc) && /postMessage/.test(workerSrc)
  )
  check(
    '大文件走「首屏优先」的流式读取',
    /beginReadText/.test(storeSrc) &&
      /readTextChunk/.test(editorSrc) &&
      /EDIT_STREAM_FIRST/.test(managerSrc) &&
      /readNextText/.test(managerSrc)
  )
  check(
    '流式读取按 32KB 分片并行补读（不把 20MB 串行成几百次 RTT）',
    /EDIT_READ_CONCURRENCY/.test(managerSrc) &&
      /readRemoteRangePipelined/.test(managerSrc) &&
      /readRemoteRangePipelined\(sftp, handle, firstLength, 0\)/.test(managerSrc)
  )
  check(
    '后台追加不触发脏标记/撤销历史',
    /Annotation\.define/.test(editorSrc) &&
      /remoteAppend\.of\(true\)/.test(editorSrc) &&
      /tr\.annotation\(remoteAppend\)/.test(editorSrc)
  )
  check(
    '载入中禁止保存，避免把半截内容写回远端',
    /loadingRef\.current/.test(editorSrc) &&
      /editor\.partialReadonly/.test(editorSrc) &&
      /editing\.loading/.test(storeSrc)
  )
  check(
    '编辑器标记为文件标签页而不是弹窗',
    /data-editor-pane/.test(editorSrc) && !/modal-overlay/.test(editorSrc)
  )
  check(
    'sftpStore 暴露编辑器标签状态',
    /editorTabActive/.test(storeSrc) && /editorDirty/.test(storeSrc)
  )
  check(
    '打开文件后文件管理面板让位',
    (() => {
      // editing 现在是带 size/received/loading/streamId 的对象，旧的 400 字符窗口
      // 已经装不下；只认 openEditor 函数体里确实同时写了 editing 和 open:false。
      const from = storeSrc.indexOf('openEditor: async')
      // closeEditor 在接口声明里也出现过，必须从 openEditor 之后再找，否则得到空串
      const body = storeSrc.slice(from, storeSrc.indexOf('closeEditor:', from))
      return /editing:\s*\{/.test(body) && /open:\s*false/.test(body)
    })()
  )
  check(
    '未保存时打开其他文件先挂起，不静默覆盖当前文档',
    /pendingEditorOpen:\s*\{\s*sessionId,\s*path\s*\}/.test(storeSrc) &&
      /get\(\)\.editorDirty/.test(storeSrc) &&
      /confirmPendingEditorOpen/.test(storeSrc)
  )
  check(
    '从文件标签关闭时先激活编辑器，确认条不会显示在隐藏区域',
    /requestCloseEditor:\s*\(\)\s*=>[\s\S]{0,180}editorTabActive:\s*true/.test(storeSrc)
  )
  check(
    '标题栏渲染编辑器文件标签',
    /data-tab-id="__editor__"/.test(tabSrc) && /editorDirty/.test(tabSrc)
  )
  check(
    '主工作区挂载常驻编辑器并隐藏终端而不卸载',
    /<RemoteEditor/.test(mainSrc) && /editorVisible/.test(mainSrc)
  )
  check(
    '打开文件的两段式反馈：0ms openingEditor + 180ms slow 阈值',
    /openingEditor:\s*\{\s*sessionId:\s*string;\s*path:\s*string;\s*slow:\s*boolean\s*\}/.test(
      storeSrc
    ) &&
      /OPEN_EDITOR_SLOW_MS\s*=\s*180/.test(storeSrc) &&
      /openingEditor:\s*\{\s*sessionId,\s*path,\s*slow:\s*false\s*\}/.test(storeSrc)
  )
  check(
    '取消打开：递增 seq 并清占位，迟到读取走 cancelReadText',
    /cancelOpeningEditor:\s*\(\)\s*=>[\s\S]{0,220}?openEditorSeq:\s*s\.openEditorSeq\s*\+\s*1[\s\S]{0,80}?openingEditor:\s*null/.test(
      storeSrc
    ) && /cancelOpeningEditor/.test(mainSrc)
  )
  check(
    '主工作区仅在 slow 时显示打开占位，标签条有首开占位',
    /openingEditor\?\.slow/.test(mainSrc) &&
      /files\.ui\.openingFile/.test(mainSrc) &&
      /data-tab-id="__editor_opening__"/.test(tabSrc) &&
      /!editing && openingEditor\?\.slow/.test(tabSrc)
  )
  check('sftpStore.saveEditor 支持 close 可选参数以原地保存', /close\?:\s*boolean/.test(storeSrc))
  check(
    '超长单行高亮先截断，避免滚动时反复扫描整行',
    /HIGHLIGHT_LINE_MAX/.test(editorSrc) && /line\.text\.slice\(0, HIGHLIGHT_LINE_MAX\)/.test(editorSrc)
  )
  check(
    '搜索命中在视口内挂出 CodeMirror Decoration.mark 高亮并区分当前命中',
    /searchHighlightExtension/.test(editorSrc) &&
      /Decoration\.mark\(\s*\{\s*class:\s*'cm-searchMatch'\s*\}\s*\)/.test(editorSrc) &&
      /cm-searchMatch-selected/.test(editorSrc) &&
      /collectVisibleSearchHighlights/.test(editorSrc)
  )
  check(
    '搜索高亮样式使用双栈共有 --c-* 变量',
    /\.cm-searchMatch/.test(editorSrc) &&
      /\.cm-searchMatch\.cm-searchMatch-selected/.test(editorSrc) &&
      /rgb\(var\(--c-warning\)/.test(editorSrc) &&
      /rgb\(var\(--c-accent\)\)/.test(editorSrc)
  )
  check(
    '活动行与日志高亮使用半透明背景且完整覆写选区层，避免选区被遮挡',
    /\.cm-activeLine['"]:\s*\{\s*backgroundColor:\s*'rgb\(var\(--c-accent\)\s*\/\s*0\.\d+\)'/.test(
      editorSrc
    ) &&
      /&\.cm-focused > \.cm-scroller > \.cm-selectionLayer \.cm-selectionBackground/.test(
        editorSrc
      ) &&
      /translucentLineBg\(rule\.background\)/.test(editorSrc)
  )
  check(
    '支持选中词同屏高亮与括号配对高亮',
    /selectionMatchExtension/.test(editorSrc) &&
      /cm-selectionMatch/.test(editorSrc) &&
      /bracketMatchExtension/.test(editorSrc) &&
      /cm-bracketMatch/.test(editorSrc)
  )
  check(
    '支持自动换行、跳转行、多光标与 F3 查找',
    /EditorView\.lineWrapping/.test(editorSrc) &&
      /EditorState\.allowMultipleSelections\.of\(true\)/.test(editorSrc) &&
      /selectNextOccurrence/.test(editorSrc) &&
      /data-editor-goto-bar/.test(editorSrc) &&
      /e\.key === 'F3'/.test(editorSrc)
  )
  check(
    '右键菜单与复制路径统一走 window.api.clip 桥（禁止 navigator.clipboard）',
    /data-editor-context-menu/.test(editorSrc) &&
      /window\.api\.clip\.write/.test(editorSrc) &&
      /window\.api\.clip\.read/.test(editorSrc) &&
      !/navigator\.clipboard/.test(editorSrc)
  )
  check(
    '状态栏展示选区统计与换行符，且撤销回保存点可清脏标',
    /data-editor-selection/.test(editorSrc) &&
      /data-editor-eol/.test(editorSrc) &&
      /isolateHistory\.of\('full'\)/.test(editorSrc) &&
      /savedDocRef\.current\?\.eq\(update\.state\.doc\)/.test(editorSrc)
  )
  check(
    '编辑器面板输出流模式与回退原因诊断属性',
    /data-editor-read-mode/.test(editorSrc) && /data-editor-fallback-reason/.test(editorSrc)
  )
  check(
    '大文件流式拉取期间跳过后台延迟探针，关闭编辑器作废在途请求',
    /setProbeBusyChecker\(\s*\(sessionId\)\s*=>\s*sftpManager\.hasActiveReadStream\(sessionId\)\s*\)/.test(
      mainEntrySrc
    ) &&
      /this\.probeBusyChecker\?\.\(record\.id\)/.test(sessionSrc) &&
      /openEditorSeq:\s*s\.openEditorSeq\s*\+\s*1/.test(storeSrc)
  )
  check(
    '内置编辑器在视口/内容/几何变化及切回前台后回收 CodeMirror 横向宽度锁死并隔离屏幕外长行',
    /horizontalExtentExtension\s*\(\)/.test(editorSrc) &&
      /syncHorizontalExtentEffect/.test(editorSrc) &&
      /buildOffscreenDecorations/.test(editorSrc) &&
      /\.cm-hscroll-offscreen/.test(editorSrc) &&
      /contain:\s*'inline-size'/.test(editorSrc) &&
      /docView\.minWidth\s*=\s*0/.test(editorSrc) &&
      /docView\.minWidthFrom\s*=\s*0/.test(editorSrc) &&
      /docView\.minWidthTo\s*=\s*0/.test(editorSrc) &&
      /view\.contentDOM\.style\.flexBasis\s*=\s*''/.test(editorSrc) &&
      /update\.docChanged/.test(editorSrc)
  )

  const bundle = path.join(OUT, 'remote-editor-search.cjs')
  await esbuild.build({
    stdin: {
      contents: `
        export {
          stepMatchIndex,
          parseGoToLine,
          summarizeSelection,
          clampEditorFontSize,
          translucentLineBg,
          EDITOR_FONT_MIN,
          EDITOR_FONT_MAX
        } from './src/renderer/src/lib/editorText'
        export {
          findLiteralMatches,
          findLiteralMatchesRaw,
          collectVisibleSearchHighlights,
          collectVisibleSelectionMatches,
          findMatchingBracket,
          SEARCH_HIGHLIGHT_DECO_LIMIT
        } from './src/renderer/src/lib/editorSearch'
      `,
      resolveDir: ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    logLevel: 'error'
  })

  const {
    stepMatchIndex,
    parseGoToLine,
    summarizeSelection,
    clampEditorFontSize,
    translucentLineBg,
    EDITOR_FONT_MIN,
    EDITOR_FONT_MAX,
    findLiteralMatches,
    findLiteralMatchesRaw,
    collectVisibleSearchHighlights,
    collectVisibleSelectionMatches,
    findMatchingBracket,
    SEARCH_HIGHLIGHT_DECO_LIMIT
  } = require(bundle)
  const matches = [
    { start: 0, end: 3 },
    { start: 8, end: 11 },
    { start: 12, end: 15 }
  ]

  check('从偏移 1 找下一个 -> 第 2 处（index 1）', stepMatchIndex(matches, 1, 'next') === 1)
  check('从末尾找下一个 -> 绕回 index 0', stepMatchIndex(matches, 15, 'next') === 0)
  check('从偏移 0 找上一个 -> 绕回最后一处（index 2）', stepMatchIndex(matches, 0, 'prev') === 2)
  check('从偏移 10 找上一个 -> index 1', stepMatchIndex(matches, 10, 'prev') === 1)
  check('空匹配返回 -1', stepMatchIndex([], 0, 'next') === -1)
  const literal = findLiteralMatches('Foo bar foo FOO', 'foo', false, 10)
  check(
    '字面量查找忽略大小写命中 3 处',
    literal.positions.length === 6 &&
      literal.positions[0] === 0 &&
      literal.positions[4] === 12
  )
  const literalSensitive = findLiteralMatches('Foo bar foo FOO', 'foo', true, 10)
  check('字面量查找区分大小写只命中 1 处', literalSensitive.positions.length === 2 && literalSensitive.positions[0] === 8)
  const capped = findLiteralMatchesRaw('aaaa', 'aa', 1)
  check('查找上限会标记 truncated', capped.truncated && capped.positions.length === 2)

  // 视口高亮：只扫可视区，区分当前命中与普通命中，不遗漏跨边界命中且不超过装饰上限
  const sampleDoc = 'line0 09\nline1 09 foo 09\nline2 bar\nline3 09'
  const sliceDoc = (from, to) => sampleDoc.slice(from, to)
  const visible = collectVisibleSearchHighlights(
    sliceDoc,
    sampleDoc.length,
    [{ from: 9, to: 24 }],
    '09',
    false,
    { start: 15, end: 17 }
  )
  check(
    '视口高亮仅收集可视区命中并标记当前激活项',
    visible.length === 2 &&
      visible[0].from === 15 &&
      visible[0].to === 17 &&
      visible[0].active === true &&
      visible[1].from === 22 &&
      visible[1].to === 24 &&
      visible[1].active === false,
    visible
  )
  const crossEdge = collectVisibleSearchHighlights(
    sliceDoc,
    sampleDoc.length,
    [{ from: 7, to: 16 }],
    '09',
    false,
    null
  )
  check(
    '视口边界截断匹配词时向前/向后补齐不漏染',
    crossEdge.some((r) => r.from === 6 && r.to === 8) &&
      crossEdge.some((r) => r.from === 15 && r.to === 17),
    crossEdge
  )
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
  check(
    '极端单字符查询受视口装饰上限保护且仍保留当前激活命中',
    cappedDeco.length <= SEARCH_HIGHLIGHT_DECO_LIMIT + 1 &&
      cappedDeco.some((r) => r.active && r.from === denseActive.start && r.to === denseActive.end),
    { count: cappedDeco.length, last: cappedDeco[cappedDeco.length - 1] }
  )
  const cleared = collectVisibleSearchHighlights(
    sliceDoc,
    sampleDoc.length,
    [{ from: 0, to: sampleDoc.length }],
    '',
    false,
    { start: 6, end: 8 }
  )
  check('空查询不产生任何搜索高亮', cleared.length === 0, cleared)

  // 选中词同屏高亮：排除主选区自身，忽略过短或跨行选区
  const selHits = collectVisibleSelectionMatches(
    sliceDoc,
    sampleDoc.length,
    [{ from: 0, to: sampleDoc.length }],
    '09',
    6,
    8
  )
  check(
    '选中词同屏高亮标出其余 3 处并排除主选区自身',
    selHits.length === 3 && !selHits.some((h) => h.from === 6 && h.to === 8),
    selHits
  )
  check(
    '单字符或跨行选区不触发同屏高亮',
    collectVisibleSelectionMatches(sliceDoc, sampleDoc.length, [{ from: 0, to: sampleDoc.length }], '0', 6, 7)
      .length === 0 &&
      collectVisibleSelectionMatches(
        sliceDoc,
        sampleDoc.length,
        [{ from: 0, to: sampleDoc.length }],
        '09\nline1',
        6,
        14
      ).length === 0
  )

  // 括号配对：支持嵌套与左右邻近光标
  const bracketDoc = 'fn({a: [1, (2 + 3)]})'
  const bSlice = (f, t) => bracketDoc.slice(f, t)
  const b1 = findMatchingBracket(bSlice, bracketDoc.length, 3)
  const b2 = findMatchingBracket(bSlice, bracketDoc.length, bracketDoc.length)
  check(
    '括号配对正确匹配嵌套花括号与光标左侧右括号',
    b1 && b1.open === 3 && b1.close === 19 && b2 && b2.open === 2 && b2.close === 20,
    { b1, b2 }
  )

  // 跳转到行解析
  check(
    '跳转到行支持行号、行:列与越界钳位',
    parseGoToLine('42', 100)?.line === 42 &&
      parseGoToLine('42:18', 100)?.col === 18 &&
      parseGoToLine('999', 100)?.line === 100 &&
      parseGoToLine('abc', 100) === null
  )

  // 选区汇总（单选区 / 多光标 / 超大跨行）
  const sumMulti = summarizeSelection(
    [
      { from: 0, to: 5 },
      { from: 20, to: 26 }
    ],
    (pos) => Math.floor(pos / 10) + 1
  )
  check(
    '选区汇总正确统计字符数、行数与多光标数',
    sumMulti.chars === 11 && sumMulti.lines === 2 && sumMulti.cursors === 2,
    sumMulti
  )
  const sumHuge = summarizeSelection([{ from: 0, to: 50000 }], (pos) => (pos === 0 ? 1 : 2000))
  check('超大跨行选区 O(1) 估算行数不卡死', sumHuge.chars === 50000 && sumHuge.lines === 2000, sumHuge)

  // 字号钳位 & 日志行背景半透明转换
  check(
    '字号缩放钳位在合法区间',
    clampEditorFontSize(4) === EDITOR_FONT_MIN && clampEditorFontSize(40) === EDITOR_FONT_MAX
  )
  check(
    '日志行背景 hex 转为半透明 rgba 不遮挡底层选区',
    translucentLineBg('#4a1d1d', 0.28) === 'rgba(74, 29, 29, 0.28)'
  )

  console.log(`\n${failed === 0 ? '远程编辑器回归全部通过' : `${failed} 项失败`}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('校验异常:', e)
  process.exit(2)
})
