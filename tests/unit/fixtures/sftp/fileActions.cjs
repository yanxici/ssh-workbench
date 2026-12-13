const fs = require('node:fs')
const path = require('node:path')

module.exports = async function fileActions({
  page, sleep, waitFor, refresh, check, setDialog, md5Local, LAB_ROOT, treeFiles, DL_DIR,
  remoteExists, dirNow, srcFile, srcFolder, junctionMade, srcFolderB, dialogCalls, rows, editFile
}) {
  /* S3 新建目录（空白处右键 → 新建文件夹 → 输入 → 确定） */
  const ctxBlank = await page.evalJs(`window.__e2e.ctxBlank()`)
  await sleep(600)
  const mk = await page.evalJs(`window.__e2e.menu('^新建文件夹$')`)
  await sleep(500)
  const mkPrompt = await page.evalJs(`window.__e2e.prompt('e2e')`)
  const mkOk = await waitFor(() => remoteExists('/e2e'), 8000)
  await refresh()
  check('空白处右键 → 新建文件夹', ctxBlank === 'ok' && mk === '新建文件夹' && mkPrompt === 'ok' && mkOk, `ctx=${ctxBlank} menu=${mk} prompt=${mkPrompt}`)

  /* S4 进入 /e2e */
  const enter = await page.evalJs(`window.__e2e.dblclick('e2e')`)
  const entered = await waitFor(async () => (await dirNow()) === '/e2e', 8000)
  check('双击进入目录', enter === 'ok' && entered, `dir=${await dirNow()}`)

  /* S5 上传单文件 */
  await setDialog('files', [srcFile])
  await page.evalJs(`window.__e2e.btn('^上传文件到')`)
  await sleep(1200)
  const upConfirm = await page.evalJs(`window.__e2e.menu('^选择文件并上传$') || 'no-confirm'`)
  const upOk = await waitFor(() => remoteExists('/e2e/one.txt'), 20000)
  const upMd5 = upOk && md5Local(path.join(LAB_ROOT, 'e2e', 'one.txt')) === md5Local(srcFile)
  await refresh()
  check('上传单文件（工具栏 → 目标目录 → 选文件）', upOk && upMd5, `confirm=${upConfirm} md5=${upMd5}`)

  /* S6 上传文件夹（保留目录名） */
  await setDialog('dirs', [srcFolder])
  await page.evalJs(`window.__e2e.btn('^上传文件夹到')`)
  /* 新行为：先弹「上传文件夹到远端目录」，确认落点后才选本地文件夹 */
  const folderDlgTitle = await page.evalJs(`window.__e2e.modalTitleHas('上传文件夹到远端目录')`)
  const folderConfirm = await page.evalJs(`window.__e2e.menu('^选择文件夹并上传$') || 'no-confirm'`)
  const upDirOk = await waitFor(
    () =>
      remoteExists('/e2e/folderA/a.txt') &&
      remoteExists('/e2e/folderA/nested/deep.bin') &&
      remoteExists('/e2e/folderA/emptySub/emptyLeaf'),
    30000
  )
  const srcTree = treeFiles(srcFolder)
  const upTree = treeFiles(path.join(LAB_ROOT, 'e2e', 'folderA'))
  const upDirSame = JSON.stringify(srcTree) === JSON.stringify(upTree)
  const junctionLeaked = junctionMade && remoteExists('/e2e/folderA/junctionLoop')
  await refresh()
  check(
    '上传文件夹（保留同名目录 + 空目录 + 跳过链接）',
    upDirOk && upDirSame && folderDlgTitle === 'ok' && folderConfirm === '选择文件夹并上传' && !junctionLeaked,
    `目标目录弹窗=${folderDlgTitle} confirm=${folderConfirm} 结构一致=${upDirSame} 空目录=${remoteExists('/e2e/folderA/emptySub/emptyLeaf')} 链接泄漏=${junctionLeaked}`
  )

  /* S6b 上传文件夹 → 自选下级目标目录（用户明确抱怨过的场景） */
  fs.mkdirSync(path.join(LAB_ROOT, 'e2e', 'sub-target'), { recursive: true })
  await refresh()
  await setDialog('dirs', [srcFolderB])
  await page.evalJs(`window.__e2e.btn('^上传文件夹到')`)
  /* 目录列表是异步拉的，等它出现再点，避免测成「弹窗还没加载」 */
  const subListed = await waitFor(
    async () => (await page.evalJs(`window.__e2e.pickDirInModal('sub-target')`)) === 'ok',
    10000,
    300
  )
  const pickSub = subListed ? 'ok' : 'no-item'
  await sleep(400)
  const subDirValue = await page.evalJs(`window.__e2e.modalDirValue()`)
  const subConfirm = await page.evalJs(`window.__e2e.menu('^选择文件夹并上传$') || 'no-confirm'`)
  const subOk = await waitFor(
    () => remoteExists('/e2e/sub-target/folderB/b.txt') && remoteExists('/e2e/sub-target/folderB/onlyEmpty/leaf'),
    30000
  )
  const subTreeSame =
    JSON.stringify(treeFiles(srcFolderB)) ===
    JSON.stringify(treeFiles(path.join(LAB_ROOT, 'e2e', 'sub-target', 'folderB')))
  await refresh()
  check(
    '上传文件夹到所选下级目录（弹窗内逐级选择）',
    pickSub === 'ok' && String(subDirValue).endsWith('/sub-target') && subOk && subTreeSame,
    `pick=${pickSub} 目录=${subDirValue} confirm=${subConfirm} 落盘=${subOk} 结构一致=${subTreeSame}`
  )

  await editFile()

  /* S8 右键下载文件 */
  fs.rmSync(DL_DIR, { recursive: true, force: true })
  fs.mkdirSync(DL_DIR, { recursive: true })
  await setDialog('dirs', [DL_DIR])
  await page.evalJs(`window.__e2e.ctx('one.txt')`)
  await sleep(700)
  const dlItem = await page.evalJs(`window.__e2e.menu('^下载$')`)
  const dlOk = await waitFor(() => fs.existsSync(path.join(DL_DIR, 'one.txt')), 20000)
  const dlSame = dlOk && md5Local(path.join(DL_DIR, 'one.txt')) === md5Local(path.join(LAB_ROOT, 'e2e', 'one.txt'))
  check('右键下载文件', dlItem === '下载' && dlOk && dlSame, `item=${dlItem} md5=${dlSame}`)

  /* S9 右键下载目录 */
  const dlFolderDir = path.join(DL_DIR, 'folder-out')
  fs.mkdirSync(dlFolderDir, { recursive: true })
  await setDialog('dirs', [dlFolderDir])
  await page.evalJs(`window.__e2e.ctx('folderA')`)
  await sleep(700)
  const dlDirItem = await page.evalJs(`window.__e2e.menu('^下载此目录$')`)
  const dlDirOk = await waitFor(
    () => fs.existsSync(path.join(dlFolderDir, 'folderA', 'nested', 'deep.bin')),
    30000
  )
  const dlDirSame = dlDirOk && JSON.stringify(treeFiles(path.join(dlFolderDir, 'folderA'))) === JSON.stringify(treeFiles(path.join(LAB_ROOT, 'e2e', 'folderA')))
  check('右键下载目录（递归）', dlDirItem === '下载此目录' && dlDirOk && dlDirSame, `item=${dlDirItem} 结构一致=${dlDirSame}`)

  /* S10 下载到默认「下载」文件夹 */
  const beforeCalls = await dialogCalls()
  await page.evalJs(`window.__e2e.ctx('folderA')`)
  await sleep(700)
  const dlDefItem = await page.evalJs(`window.__e2e.menu('^下载到')`)
  const afterCalls = await dialogCalls()
  check('下载到默认目录（不弹系统对话框）', dlDefItem !== null && afterCalls === beforeCalls, `item=${dlDefItem} 对话框调用 ${beforeCalls}→${afterCalls}`)

  /* S11 重命名 */
  await refresh()
  await page.evalJs(`window.__e2e.ctx('one.txt')`)
  await sleep(700)
  const rnItem = await page.evalJs(`window.__e2e.menu('^重命名$')`)
  await sleep(500)
  const rnDone = await page.evalJs(`window.__e2e.prompt('two.txt')`)
  const rnOk = await waitFor(() => remoteExists('/e2e/two.txt') && !remoteExists('/e2e/one.txt'), 10000)
  await refresh()
  check('右键重命名', rnItem === '重命名' && rnDone === 'ok' && rnOk, `item=${rnItem}`)

  /* S12 删除 */
  await page.evalJs(`window.__e2e.ctx('two.txt')`)
  await sleep(700)
  const delItem = await page.evalJs(`window.__e2e.menu('^(删除|删除目录)$')`)
  await sleep(600)
  const delConfirm = await page.evalJs('window.__e2e.confirmDanger()')
  const delOk = await waitFor(() => !remoteExists('/e2e/two.txt'), 10000)
  await refresh()
  check('右键删除（含确认框）', delItem === '删除' && delConfirm === 'ok' && delOk, `item=${delItem}`)

  /* S13 删除目录 */
  await page.evalJs(`window.__e2e.ctx('folderA')`)
  await sleep(700)
  const delDirItem = await page.evalJs(`window.__e2e.menu('^删除目录$')`)
  await sleep(600)
  await page.evalJs('window.__e2e.confirmDanger()')
  const delDirOk = await waitFor(() => !remoteExists('/e2e/folderA'), 15000)
  await refresh()
  check('右键删除目录（递归）', delDirItem === '删除目录' && delDirOk, `item=${delDirItem}`)

  /* S14 刷新：远端新增文件后点刷新，必须真的重拉一次（而不是吃 30 秒目录缓存），
     并且点击瞬间按钮要进入「正在刷新…」的在途态 —— 之前按钮既不发请求也没有任何反馈，
     用户看到的就只是「按不下去」。 */
  const probeFile = path.join(LAB_ROOT, 'e2e', 'fresh-probe.txt')
  fs.writeFileSync(probeFile, 'fresh\n')
  const probeBefore = await page.evalJs("!!window.__e2e.row('fresh-probe.txt')")
  await page.evalJs('window.__e2e.watchRefresh()')
  const refreshClicked = await page.evalJs("window.__e2e.btn('^刷新当前目录$')")
  const probeUp = await waitFor(() => page.evalJs("!!window.__e2e.row('fresh-probe.txt')"), 15000, 200)
  await sleep(400)
  const refreshBusy = await page.evalJs('window.__e2e.refreshBusy()')
  await page.evalJs('window.__e2e.unwatchRefresh()')
  const rowCount = await rows()
  check(
    '刷新真的重拉目录（远端新文件立刻出现）',
    refreshClicked === true && probeBefore === false && probeUp,
    '点中=' + refreshClicked + ' 刷新前可见=' + probeBefore + ' 刷新后可见=' + probeUp + ' 行数=' + rowCount
  )
  check(
    '刷新期间按钮进入在途态（disabled + 转圈）',
    !!refreshBusy && refreshBusy.busy && refreshBusy.disabled && refreshBusy.spin,
    JSON.stringify(refreshBusy)
  )

}
