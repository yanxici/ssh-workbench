const fs = require('node:fs')
const path = require('node:path')

module.exports = async function largeTransfers({
  page, sleep, waitFor, refresh, check, setDialog, md5Local, LAB_ROOT, treeFiles, DL_DIR,
  bigLogLines, bigLogNeedle, STRESS, LOCAL_SRC, fileOnly
}) {
  /* S14b 20MB 真实日志：性能回归必须走完整 UI 链路（读盘 → IPC → CodeMirror），
     不能只在渲染层里塞一个字符串自欺欺人。 */
  if (process.env.E2E_EDITOR_20MB === '1') {
    await refresh()
    const bigRow = await waitFor(() => page.evalJs("!!window.__e2e.row('big.log')"), 15000)
    const bigMetrics = await page.evalJs("window.__e2e.editorOpenTimed('big.log')")
    const bigReady = !!bigMetrics && !bigMetrics.error && !bigMetrics.timeout
    check(
      '20MB 日志首屏可编辑（不等整份文件读完）',
      bigRow && bigReady && bigMetrics.ms < 800 && bigMetrics.rendered > 0,
      `首屏 ${bigMetrics.ms}ms = 首包 ${bigMetrics.readMs}ms + 构建 ${bigMetrics.buildMs}ms, ` +
        `bytes=${bigMetrics.bytes} firstChunkLines=${bigMetrics.lines} rendered=${bigMetrics.rendered}`
    )

    const bigLoaded = await page.evalJs('window.__e2e.editorWaitLoaded()')
    check(
      '20MB 日志后台完整载入（字节数与行数对齐）',
      bigLoaded && !bigLoaded.timeout && !bigLoaded.error &&
        bigLoaded.received === bigLoaded.size &&
        bigLoaded.lines === bigLogLines &&
        bigLoaded.ms < 5000,
      JSON.stringify(bigLoaded)
    )

    const bigFindOpen = await page.evalJs('window.__e2e.editorFindOpen()')
    await waitFor(
      async () => (await page.evalJs('window.__e2e.editorFindStatus()')) !== null,
      5000
    )
    const bigFindStarted = Date.now()
    const bigFindTyped = await page.evalJs(
      `window.__e2e.editorFind(${JSON.stringify(bigLogNeedle)})`
    )
    const bigFindMatched = await waitFor(async () => {
      const s = await page.evalJs('window.__e2e.editorFindStatus()')
      return s && /(?:共\s*1\s*处|1\s+matches?|1\/1)/.test(s) && !/搜索中|Searching/.test(s)
    }, 10000)
    const bigFindMs = Date.now() - bigFindStarted
    if (bigFindMatched) await page.evalJs('window.__e2e.editorFindNext()')
    const bigFindJumped = bigFindMatched
      ? await waitFor(async () => (await page.evalJs('window.__e2e.editorFindStatus()')) === '1/1', 3000)
      : false
    const bigFindStatus = bigFindJumped ? await page.evalJs('window.__e2e.editorFindStatus()') : null
    const bigFindClosed = await page.evalJs('window.__e2e.editorCloseFind()')
    check(
      '20MB 日志查找走 Worker（不阻塞输入，命中末尾行）',
      bigFindOpen === 'ok' && bigFindTyped === 'ok' && bigFindMatched &&
        bigFindStatus === '1/1' && bigFindClosed === 'ok' && bigFindMs < 2000,
      `open=${bigFindOpen} ms=${bigFindMs} status=${bigFindStatus} close=${bigFindClosed}`
    )

    const away = await page.evalJs('window.__e2e.terminalTabClick()')
    const hidden = await waitFor(
      () => page.evalJs("window.__e2e.editorActive() === '0'"),
      3000,
      50
    )
    const xtermAway = await page.evalJs('window.__e2e.terminalCount()')
    const back = await page.evalJs('window.__e2e.editorClickTab()')
    const shown = await waitFor(
      () => page.evalJs("window.__e2e.editorActive() === '1'"),
      3000,
      50
    )
    check(
      '编辑器嵌入主工作区：切回终端不卸载 xterm，再切回文件标签仍可用',
      away === 'ok' && hidden && xtermAway > 0 && back === 'ok' && shown,
      `away=${away} hidden=${hidden} xterm=${xtermAway} back=${back} shown=${shown}`
    )

    const inserted = await page.evalJs("window.__e2e.editorInsertAtCursor('X')")
    const dirty = await waitFor(
      () => page.evalJs("window.__e2e.editorDirty() === '1'"),
      3000,
      50
    )
    check(
      '20MB 日志单字符输入进入脏状态（输入路径不遍历全文）',
      inserted && inserted.ok && dirty,
      JSON.stringify(inserted)
    )

    const closeClicked = await page.evalJs('window.__e2e.editorCloseTab()')
    const confirmShown = await waitFor(
      () => page.evalJs('window.__e2e.editorConfirmCloseVisible()'),
      3000,
      50
    )
    const discard = await page.evalJs('window.__e2e.editorDiscardClose()')
    const closed = await waitFor(
      () => page.evalJs('window.__e2e.editorRoot() === null'),
      5000,
      50
    )
    const xtermAfter = await page.evalJs('window.__e2e.terminalCount()')
    check(
      '关闭 20MB 文件标签走未保存确认，关闭后终端仍在',
      closeClicked === 'ok' && confirmShown && discard === 'ok' && closed && xtermAfter > 0,
      `close=${closeClicked} confirm=${confirmShown} discard=${discard} closed=${closed} xterm=${xtermAfter}`
    )
  }

  /* S15 sz 接收：远端 sz 发 1MB，本地必须完整落盘（md5 一致）。
     走的是 lab 里新加的 @@SZ: 钩子 —— 它是按真 sz 的行为写的发送端：发 ZRQINIT、
     每帧 ZCRCW 等 ZACK、收到 ZRPOS 会回退到该偏移续发。 */
  const szSize = 1024 * 1024
  fs.rmSync(DL_DIR, { recursive: true, force: true })
  fs.mkdirSync(DL_DIR, { recursive: true })
  await setDialog('dirs', [DL_DIR])
  const sessionId = await page.evalJs(
    "window.api.session.list().then(r => (r && r.ok && r.data && r.data[0] ? r.data[0].id : null))"
  )
  const szSrc = path.join(LAB_ROOT, 'big.bin')
  fs.rmSync(szSrc, { force: true })
  const szCmd = '@@SZ:big.bin:' + szSize + ':16384@@'
  const szWrote = await page.evalJs(
    'window.api.session.write(' + JSON.stringify(sessionId) + ', ' + JSON.stringify(szCmd) + ').then(r => !!(r && r.ok))'
  )
  const szPrompt = await waitFor(
    () => page.evalJs("window.__e2e.modalTitleHas('接收远端文件')"),
    25000,
    200
  )
  const szAccept = await page.evalJs('window.__e2e.zmodemAccept()')
  const szPath = path.join(DL_DIR, 'big.bin')
  const szTrace = []
  const szDone = await waitFor(
    async () => {
      const panel = await page.evalJs('window.__e2e.zmodemPanel()').catch(() => '')
      const size = fs.existsSync(szPath) ? fs.statSync(szPath).size : -1
      szTrace.push((Date.now() % 1000000) + ' size=' + size + ' ' + String(panel).slice(0, 60))
      return size === szSize
    },
    90000,
    1000
  )
  const szMd5Ok = szDone && md5Local(szPath) === md5Local(szSrc)
  const szPanel = await page.evalJs('window.__e2e.zmodemPanel()')
  if (!szDone) console.log('[sz-trace]\n' + szTrace.slice(0, 60).join('\n'))
  check(
    'sz 接收大文件（1MB，md5 一致）',
    szWrote && !!szPrompt && szAccept === 'ok' && szDone && szMd5Ok,
    'write=' + szWrote + ' 确认弹窗=' + szPrompt + ' 接收=' + szAccept + ' 落盘=' + szDone + ' md5=' + szMd5Ok + ' 面板=' + String(szPanel).slice(0, 60)
  )

  /* ---------------- 压测 ---------------- */
  if (STRESS) {
    const bigDir = path.join(LOCAL_SRC, 'stress')
    fs.rmSync(bigDir, { recursive: true, force: true })
    fs.mkdirSync(bigDir, { recursive: true })
    const N = 320
    let totalBytes = 0
    for (let i = 0; i < N; i++) {
      const buf = crypto.randomBytes(2 * 1024)
      fs.writeFileSync(path.join(bigDir, `f${String(i).padStart(3, '0')}.bin`), buf)
      totalBytes += buf.length
    }
    for (let i = 0; i < 2; i++) {
      const buf = crypto.randomBytes(5 * 1024 * 1024)
      fs.writeFileSync(path.join(bigDir, `big${i}.bin`), buf)
      totalBytes += buf.length
    }
    fs.mkdirSync(path.join(LAB_ROOT, 'e2e'), { recursive: true })
    await setDialog('dirs', [bigDir])
    const tUp = Date.now()
    await page.evalJs(`window.__e2e.btn('^上传文件夹到')`)
    await sleep(600)
    const stressConfirm = await page.evalJs(`window.__e2e.menu('^选择文件夹并上传$') || 'no-confirm'`)
    if (!/选择文件夹并上传/.test(stressConfirm || ''))
      throw new Error('压测：目标目录确认按钮没点到 ' + stressConfirm)
    const expect = N + 2
    const allUp = await waitFor(() => {
      const dst = path.join(LAB_ROOT, 'e2e', 'stress')
      if (!fs.existsSync(dst)) return false
      return fs.readdirSync(dst).length >= expect
    }, 180000, 500)
    const upSec = ((Date.now() - tUp) / 1000).toFixed(1)
    await sleep(3000)
    const dst = path.join(LAB_ROOT, 'e2e', 'stress')
    const srcTreeBig = treeFiles(bigDir)
    const dstTreeBig = treeFiles(dst)
    const sameKeys = Object.keys(srcTreeBig).length === Object.keys(dstTreeBig).length
    const bad = Object.keys(srcTreeBig).filter((k) => srcTreeBig[k] !== dstTreeBig[k])
    check(
      `压测上传 ${expect} 个文件（${(totalBytes / 1024 / 1024).toFixed(1)} MB）`,
      allUp && sameKeys && bad.length === 0,
      `${upSec}s, 结构一致=${sameKeys}, md5 不符=${bad.length}${bad.length ? ' → ' + bad.slice(0, 3).join(',') : ''}`
    )

    /* 回读下载校验：右键 stress 目录 → 下载此目录（按 md5 多重集比对，不依赖本地落盘路径） */
    const dlStress = path.join(DL_DIR, 'stress-back')
    fs.rmSync(dlStress, { recursive: true, force: true })
    fs.mkdirSync(dlStress, { recursive: true })
    await setDialog('dirs', [dlStress])
    await refresh()
    await page.evalJs(`window.__e2e.ctx('stress')`)
    await sleep(800)
    const dlItem2 = await page.evalJs(`window.__e2e.menu('^下载此目录$')`)
    const tDl = Date.now()
    const want = Object.values(fileOnly(srcTreeBig)).sort()
    const backOk = await waitFor(() => {
      const got = Object.values(fileOnly(treeFiles(dlStress))).sort()
      return got.length >= want.length && got.join() === want.join()
    }, 180000, 500)
    const dlSec = ((Date.now() - tDl) / 1000).toFixed(1)
    const backTree = fileOnly(treeFiles(dlStress))
    const gotList = Object.values(backTree).sort()
    const dlBad = want.filter((h, i) => gotList[i] !== h)
    check(
      `压测下载回读 ${expect} 个文件`,
      backOk && dlBad.length === 0 && gotList.length === want.length,
      `item=${dlItem2} ${dlSec}s, 回读=${gotList.length}/${want.length}, md5 不符=${dlBad.length}`
    )

    check(
      '压测吞吐',
      true,
      `上传 ${(totalBytes / 1024 / 1024 / (Number(upSec) || 1)).toFixed(1)} MB/s，下载 ${(totalBytes / 1024 / 1024 / (Number(dlSec) || 1)).toFixed(1)} MB/s`
    )
  }

}
