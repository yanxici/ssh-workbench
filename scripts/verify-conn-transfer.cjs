/**
 * 连接导出 / 导入测试：模拟两台电脑（各自的数据目录 + 各自的加密密钥，互相解不开），
 * 驱动主进程真实代码 connTransfer / repository / vault。
 * 覆盖：带凭据导出、私钥去重、跳板机重映射、代理密码、口令加密 / 错口令 / 篡改、
 *       重复导入（跳过 / 覆盖）、只导出部分分组、坏文件、3000 条规模。
 * 用法：node scripts/verify-conn-transfer.cjs
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const OUT_DIR = path.join(ROOT, '.tsc-verify')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-transfer-'))
fs.mkdirSync(OUT_DIR, { recursive: true })

/* electron 桩：每台「电脑」有自己的 userData 和密钥，模拟 DPAPI 绑定本机账户 */
const stub = path.join(OUT_DIR, 'electron-transfer-stub.cjs')
fs.writeFileSync(
  stub,
  `const crypto = require('crypto')
const dir = process.env.SW_MACHINE_DIR
const key = crypto.createHash('sha256').update('machine:' + dir).digest()
module.exports = {
  app: { getPath: () => dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString(s) {
      if (process.env.SW_FAIL_SECRET === '1') throw new Error('secret write failure')
      const iv = crypto.randomBytes(12)
      const c = crypto.createCipheriv('aes-256-gcm', key, iv)
      const d = Buffer.concat([c.update(s, 'utf8'), c.final()])
      return Buffer.concat([iv, c.getAuthTag(), d])
    },
    decryptString(b) {
      const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
      d.setAuthTag(b.subarray(12, 28))
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
    }
  }
}`
)
const bundle = path.join(OUT_DIR, 'transfer-bundle.cjs')
esbuild.buildSync({
  stdin: {
    contents: `
      export * from './src/main/store/connTransfer'
      export * from './src/main/store/repository'
      export { getSecret } from './src/main/store/vault'
      export { listSerialPorts } from './src/main/transport/serialPorts'
    `,
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  external: ['ssh2'],
  logLevel: 'error',
  alias: { electron: stub, '@shared': path.join(ROOT, 'src/shared') }
})

/** 开一台新「电脑」：独立模块实例（独立缓存）+ 独立数据目录 + 独立密钥 */
function machine(name) {
  const dir = path.join(work, name)
  fs.mkdirSync(dir, { recursive: true })
  process.env.SW_MACHINE_DIR = dir
  delete require.cache[require.resolve(bundle)]
  const M = require(bundle)
  M.dir = dir
  return M
}

let pass = 0
let fail = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    fails.push(`${name} ${detail}`)
  }
}
async function rejects(name, p, pattern) {
  try {
    await p
    check(name, false, '没有报错')
  } catch (e) {
    check(name, pattern.test(e.message), `报错：${e.message}`)
  }
}
const byName = (list) => new Map(list.map((c) => [c.name, c]))

async function main() {
  /* ================= 电脑 A：准备数据 ================= */
  const A = machine('A')
  const keyFile = path.join(A.dir, 'node_key')
  /*
   * 必须是真能被 ssh2 解析的私钥。
   * 导入侧现在会过 inspectPrivateKey（与「手动选私钥」同一套校验），
   * 免得把别人机器上那些 .pub、截断、别的封装塞进 data/keys/ 后连接时才炸。
   * 用一把假 PEM 当夹具的话，这条路径永远进不去。
   */
  const keyData = Buffer.from(require('ssh2').utils.generateKeyPairSync('rsa', { bits: 2048 }).private)
  fs.writeFileSync(keyFile, keyData)

  const mk = (o) =>
    A.saveConnection({ host: '10.0.0.1', port: 22, username: 'root', authType: 'password', group: 'G1', tags: [], ...o })
  await mk({ name: '网关-1', password: 'pw-c1', port: 1001 })
  await mk({ name: '网关-2', password: 'pw-c2', port: 1002, tags: ['网'], color: '#ff0000', remark: '备注' })
  await mk({ name: '无密码', port: 1003 })
  for (let i = 0; i < 5; i++) {
    await mk({ name: `节点-${i}`, port: 2000 + i, authType: 'privateKey', privateKeyPath: keyFile, passphrase: i === 0 ? 'kp' : undefined, group: 'G2' })
  }
  await mk({ name: '丢私钥', port: 3000, authType: 'privateKey', privateKeyPath: path.join(A.dir, 'nope'), group: 'G2' })
  const jump = await mk({ name: '跳板', port: 4000, password: 'pw-jump', group: 'G2' })
  await mk({
    name: '经跳板',
    port: 4001,
    password: 'pw-target',
    group: 'G1',
    proxyJump: [jump.id],
    proxy: { type: 'socks5', host: '1.2.3.4', port: 1080, username: 'pu', password: 'proxy-pw' }
  })
  const listA = await A.listConnections()

  /* ================= 直接拷数据目录的问题（对照） ================= */
  {
    const Copy = machine('copy')
    fs.mkdirSync(path.join(Copy.dir, 'data'), { recursive: true })
    for (const f of ['connections.json', 'secrets.json']) {
      fs.copyFileSync(path.join(A.dir, 'data', f), path.join(Copy.dir, 'data', f))
    }
    const c1 = (await Copy.listConnections()).find((c) => c.name === '网关-1')
    check('对照：直接拷目录密码解不开', !(await Copy.getSecret(c1.id)).password)
  }

  /* ================= 导出 ================= */
  const fPlain = path.join(work, 'plain.swconn')
  const e1 = await A.exportConnectionsToFile(fPlain, { includeSecrets: true })
  check('导出条数', e1.count === listA.length, `${e1.count}/${listA.length}`)
  check('5 台共用私钥只打包 1 份', e1.keyCount === 1, `实际 ${e1.keyCount}`)
  check('统计无密码连接', e1.noPassword === 1, `实际 ${e1.noPassword}`)
  check('统计丢失私钥', e1.missingKeys === 1, `实际 ${e1.missingKeys}`)
  check('全量导出不丢跳板', e1.droppedJumps === 0)
  check('导出后不留临时文件', !fs.existsSync(`${fPlain}.tmp`))

  const fLock = path.join(work, 'locked.swconn')
  await A.exportConnectionsToFile(fLock, { includeSecrets: true, passphrase: 'abcd1234' })
  const rawLock = fs.readFileSync(fLock, 'utf8')
  check('加密文件里没有明文密码', !rawLock.includes('pw-c1') && !rawLock.includes('TESTKEY'))
  check('加密文件里没有连接名', !rawLock.includes('网关'))
  await rejects('口令太短被拒绝', A.exportConnectionsToFile(path.join(work, 'x'), { includeSecrets: true, passphrase: 'ab' }), /至少/)

  const fNoSec = path.join(work, 'nosecret.swconn')
  await A.exportConnectionsToFile(fNoSec, { includeSecrets: false })
  const rawNoSec = fs.readFileSync(fNoSec, 'utf8')
  check('不带凭据时没有密码和私钥', !rawNoSec.includes('pw-') && !rawNoSec.includes('TESTKEY') && !rawNoSec.includes('proxy-pw'))

  const fG1 = path.join(work, 'g1.swconn')
  const eG1 = await A.exportConnectionsToFile(fG1, { includeSecrets: true, groups: ['G1'] })
  check('只导出 G1', eG1.count === listA.filter((c) => c.group === 'G1').length, `实际 ${eG1.count}`)
  check('G1 不含私钥', eG1.keyCount === 0)
  check('跳板机不在范围内被去掉', eG1.droppedJumps === 1, `实际 ${eG1.droppedJumps}`)
  await rejects('空范围报错', A.exportConnectionsToFile(path.join(work, 'x'), { includeSecrets: true, groups: ['不存在'] }), /没有连接/)

  /* ================= 电脑 B：导入（明文文件） ================= */
  const B = machine('B')
  const pv = await B.previewImport(fPlain)
  check('预览条数', pv.count === listA.length && pv.duplicates === 0, JSON.stringify({ count: pv.count, dup: pv.duplicates }))
  check('预览分组', pv.groups.map((g) => g.name).join() === 'G1,G2')
  check('预览私钥数', pv.keyCount === 1)

  const r1 = await B.applyImport(fPlain, undefined, 'skip')
  check('导入新增', r1.added === listA.length && r1.skipped === 0, JSON.stringify(r1))
  check('私钥写入 1 个文件', r1.keysWritten === 1)

  const listB = await B.listConnections()
  const mB = byName(listB)
  check('B 上连接 id 是新生成的', listB.every((c) => !listA.some((a) => a.id === c.id)))
  check('密码在 B 上能解开', (await B.getSecret(mB.get('网关-1').id)).password === 'pw-c1')
  check('B 的 secrets 用 B 的密钥加密', !fs.readFileSync(path.join(B.dir, 'data', 'secrets.json'), 'utf8').includes('pw-c1'))
  const c2 = mB.get('网关-2')
  check('标签/颜色/备注保留', c2.tags[0] === '网' && c2.color === '#ff0000' && c2.remark === '备注')

  const nodes = listB.filter((c) => c.name.startsWith('节点-'))
  const kp = nodes[0].privateKeyPath
  check('私钥路径改到 B 的数据目录', kp && kp.startsWith(path.join(B.dir, 'data', 'keys')), kp)
  check('私钥内容一致', kp && fs.readFileSync(kp).equals(keyData))
  check('5 台节点指向同一私钥文件', nodes.length === 5 && nodes.every((c) => c.privateKeyPath === kp))
  check('私钥口令带过来', (await B.getSecret(mB.get('节点-0').id)).passphrase === 'kp')
  check('丢私钥的连接保留为私钥认证但没有路径', mB.get('丢私钥').authType === 'privateKey' && !mB.get('丢私钥').privateKeyPath)

  const tgt = mB.get('经跳板')
  check('跳板机引用改成 B 上的 id', tgt.proxyJump?.length === 1 && tgt.proxyJump[0] === mB.get('跳板').id)
  check('代理配置保留且不落明文', tgt.proxy?.host === '1.2.3.4' && tgt.proxy.password === undefined)
  check('代理密码进凭据', (await B.getSecret(tgt.id)).proxyPassword === 'proxy-pw')
  check('connections.json 里没有明文密码', !fs.readFileSync(path.join(B.dir, 'data', 'connections.json'), 'utf8').includes('pw-'))

  /* ---- 重复导入 ---- */
  const pv2 = await B.previewImport(fPlain)
  check('再次预览全部识别为重复', pv2.duplicates === listA.length, `实际 ${pv2.duplicates}`)
  const r2 = await B.applyImport(fPlain, undefined, 'skip')
  check('跳过模式不新增', r2.added === 0 && r2.skipped === listA.length && r2.keysWritten === 0, JSON.stringify(r2))
  check('跳过后条数不变', (await B.listConnections()).length === listA.length)

  // B 上改密码，覆盖导入后应恢复成文件里的
  await B.saveConnection({ ...mB.get('网关-1'), password: 'changed-on-B' })
  const r3 = await B.applyImport(fPlain, undefined, 'overwrite')
  check('覆盖模式', r3.updated === listA.length && r3.added === 0, JSON.stringify(r3))
  check('覆盖后密码恢复', (await B.getSecret(mB.get('网关-1').id)).password === 'pw-c1')
  check('覆盖后 id 不变', (await B.listConnections()).every((c) => listB.some((b) => b.id === c.id)))

  // 无凭据文件覆盖：不应清掉已有密码
  await B.applyImport(fNoSec, undefined, 'overwrite')
  check('无凭据文件覆盖保留原密码', (await B.getSecret(mB.get('网关-1').id)).password === 'pw-c1')
  check('无凭据文件覆盖保留私钥路径', byName(await B.listConnections()).get('节点-1').privateKeyPath === kp)

  /* ---- 覆盖全部（replace）模式 ---- */
  {
    const R = machine('R')
    const oldOnly = await R.saveConnection({
      name: '仅本机旧连接',
      host: '10.9.9.9',
      port: 22,
      username: 'old',
      authType: 'password',
      password: 'old-secret-must-clear',
      group: 'OldGroup',
      tags: []
    })
    const oldSame = await R.saveConnection({
      name: '网关-1',
      host: '10.0.0.1',
      port: 1001,
      username: 'root',
      authType: 'password',
      password: 'local-pw-should-not-leak',
      group: 'G1',
      tags: []
    })

    // 仅含非法条目的文件不能把现有连接清空
    const fAllInvalid = path.join(work, 'all-invalid.swconn')
    fs.writeFileSync(
      fAllInvalid,
      JSON.stringify({
        format: 'ssh-workbench-connections',
        version: 1,
        encrypted: false,
        payload: { connections: [{ name: '坏条目', host: '', port: 0, username: '', authType: 'password' }], keys: {} }
      })
    )
    await rejects('覆盖全部拒绝无有效连接的备份', R.applyImport(fAllInvalid, undefined, 'replace'), /没有可导入的有效连接/)
    check('被拒绝后原有连接完好', (await R.listConnections()).length === 2)

    // 正常覆盖全部（仅 G1 备份）：旧连接与旧凭据必须清空，仅保留备份内容
    const rRep = await R.applyImport(fG1, undefined, 'replace')
    const listR = await R.listConnections()
    const expectedG1 = listA.filter((c) => c.group === 'G1').length
    check('覆盖全部返回新增条数且无 updated', rRep.added === expectedG1 && rRep.updated === 0, JSON.stringify(rRep))
    check('覆盖全部后列表精确等于备份条数', listR.length === expectedG1, `${listR.length}/${expectedG1}`)
    check('旧连接已被清空', !listR.some((c) => c.name === '仅本机旧连接'))
    check('旧连接凭据已从保险箱清除', !(await R.getSecret(oldOnly.id)).password)
    check('同名旧连接 id 不沿用且旧凭据已清除', !listR.some((c) => c.id === oldSame.id) && !(await R.getSecret(oldSame.id)).password)
    const newGw1 = byName(listR).get('网关-1')
    check('覆盖全部后新连接密码来自备份', newGw1 && (await R.getSecret(newGw1.id)).password === 'pw-c1')

    // 无凭据文件覆盖全部：不应沿用本机旧密码
    await R.applyImport(fNoSec, undefined, 'replace')
    const newGw1NoSec = byName(await R.listConnections()).get('网关-1')
    check('无凭据文件覆盖全部不保留旧密码', newGw1NoSec && !(await R.getSecret(newGw1NoSec.id)).password)

    // 凭据写入失败时，连接列表与凭据必须一起回到覆盖前状态
    await R.applyImport(fG1, undefined, 'replace')
    process.env.SW_FAIL_SECRET = '1'
    await rejects('凭据写入失败会拒绝覆盖全部', R.applyImport(fG1, undefined, 'replace'), /secret write failure/)
    delete process.env.SW_FAIL_SECRET
    const afterFailedReplace = await R.listConnections()
    check('凭据失败后连接列表回滚', afterFailedReplace.length === listA.filter((c) => c.group === 'G1').length)
    const failedReplaceGw1 = byName(afterFailedReplace).get('网关-1')
    check(
      '凭据失败后新连接密码保持可用',
      Boolean(failedReplaceGw1) && (await R.getSecret(failedReplaceGw1.id)).password === 'pw-c1'
    )
  }

  /* ================= 电脑 C：加密文件 ================= */
  const C = machine('C')
  check('识别为加密文件', (await C.inspectImportFile(fLock)).encrypted === true)
  await rejects('加密文件不给口令', C.previewImport(fLock), /口令/)
  await rejects('口令错误', C.previewImport(fLock, 'wrong-pass'), /口令错误/)
  const tampered = JSON.parse(rawLock)
  const d = Buffer.from(tampered.data, 'base64')
  d[10] ^= 0xff
  tampered.data = d.toString('base64')
  const fTamper = path.join(work, 'tamper.swconn')
  fs.writeFileSync(fTamper, JSON.stringify(tampered))
  await rejects('文件被篡改', C.previewImport(fTamper, 'abcd1234'), /口令错误|损坏/)
  const evil = { ...JSON.parse(rawLock), kdf: { ...JSON.parse(rawLock).kdf, N: 2 ** 24 } }
  const fEvil = path.join(work, 'evil.swconn')
  fs.writeFileSync(fEvil, JSON.stringify(evil))
  await rejects('异常加密参数被拒绝', C.previewImport(fEvil, 'abcd1234'), /格式不正确/)

  const rC = await C.applyImport(fLock, 'abcd1234', 'skip')
  check('加密文件导入成功', rC.added === listA.length, JSON.stringify(rC))
  const mC = byName(await C.listConnections())
  check('加密文件导入后密码可用', (await C.getSecret(mC.get('经跳板').id)).password === 'pw-target')

  /* ================= 坏文件 ================= */
  const bad = (name, content) => {
    const f = path.join(work, `bad-${name}.swconn`)
    fs.writeFileSync(f, content)
    return f
  }
  await rejects('非 JSON', C.previewImport(bad('a', 'hello')), /无法解析/)
  await rejects('别的 JSON', C.previewImport(bad('b', '{"a":1}')), /不是 Portix/)
  await rejects('版本过新', C.previewImport(bad('c', JSON.stringify({ format: 'ssh-workbench-connections', version: 99 }))), /版本/)
  const mixed = bad(
    'd',
    JSON.stringify({
      format: 'ssh-workbench-connections',
      version: 1,
      encrypted: false,
      payload: {
        connections: [
          { ref: 'x', name: 'ok', host: 'h', port: 22, username: 'u', authType: 'password', group: '', tags: [] },
          { name: '缺地址', port: 22, username: 'u', authType: 'password' },
          { name: '端口错', host: 'h', port: 99999, username: 'u', authType: 'password' },
          { name: '认证错', host: 'h', port: 22, username: 'u', authType: 'evil' },
          null
        ],
        keys: { k: { name: '../../evil', data: Buffer.from('x').toString('base64') } }
      }
    })
  )
  const D = machine('D')
  const pvD = await D.previewImport(mixed)
  check('坏条目被识别', pvD.count === 1 && pvD.invalid === 4, JSON.stringify({ count: pvD.count, invalid: pvD.invalid }))
  const rD = await D.applyImport(mixed, undefined, 'skip')
  check('只导入合法条目', rD.added === 1 && rD.invalid === 4)
  check('空分组归到默认', (await D.listConnections())[0].group === '默认')
  check('私钥文件名不能跳出目录', !fs.existsSync(path.join(D.dir, 'evil')) && !fs.existsSync(path.join(D.dir, 'data', 'evil')))

  /* ================= 串口连接：导出 / 导入 / 按 USB 身份找回端口 ================= */
  {
    const E = machine('E')
    const ser = (name, serial) =>
      E.saveConnection({
        kind: 'serial',
        name,
        host: '',
        port: 0,
        username: '',
        authType: 'password',
        group: 'SER',
        tags: [],
        serial: {
          path: 'COM3',
          baudRate: 115200,
          dataBits: 8,
          stopBits: 1,
          parity: 'none',
          flowControl: 'none',
          charset: 'utf-8',
          newline: 'cr',
          ...serial
        }
      })
    await ser('控制台-A', { path: 'COM3', usbSerialNumber: 'SN-AAA' })
    await ser('控制台-B', { path: 'COM9' })
    // 同名不同端口：串口没有 host/port 可区分，判定必须看端口路径
    await ser('控制台-B', { path: 'COM11' })

    const fSerial = path.join(work, 'serial.swconn')
    const eSerial = await E.exportConnectionsToFile(fSerial, { includeSecrets: true })
    check('串口连接全部导出', eSerial.count === 3, `实际 ${eSerial.count}`)
    // 串口落库时 authType 被统一成 password，若照 SSH 统计会凭空多出「没有密码」告警
    check('串口不计入无密码统计', eSerial.noPassword === 0, `实际 ${eSerial.noPassword}`)
    const rawSerial = fs.readFileSync(fSerial, 'utf8')
    check('导出文件带 USB 身份', rawSerial.includes('SN-AAA'))

    const F = machine('F')
    // 对方机器上只有一台设备：COM 号与导出方不同，但 serialNumber 相同
    F.setSerialPortLister(async () => [
      { path: 'COM7', serialNumber: 'SN-AAA', pnpId: 'USB\\VID_10C4&PID_EA60\\AAA' }
    ])
    const pvS = await F.previewImport(fSerial)
    check('预览识别串口条数', pvS.serialCount === 3, `实际 ${pvS.serialCount}`)
    check('预览算出一条对得上、两条待确认', pvS.pendingPorts === 2, `实际 ${pvS.pendingPorts}`)

    const rS = await F.applyImport(fSerial, undefined, 'skip')
    check('串口连接全部导入', rS.added === 3 && rS.invalid === 0, JSON.stringify(rS))
    check('导入返回待确认数', rS.pendingPorts === 2, `实际 ${rS.pendingPorts}`)

    const sList = await F.listConnections()
    const a = sList.find((c) => c.name === '控制台-A')
    check('按 USB 身份找回端口', a.serial.path === 'COM7' && a.serial.pathPending === false, JSON.stringify(a.serial))
    check('找回后身份字段保留', a.serial.usbSerialNumber === 'SN-AAA')
    check('串口连接的 kind 与空地址', a.kind === 'serial' && a.host === '' && a.port === 0 && a.username === '')
    check('串口连接不写凭据', !(await F.getSecret(a.id)).password)
    const bList = sList.filter((c) => c.name === '控制台-B')
    check('同名不同端口不算重复', bList.length === 2, `实际 ${bList.length}`)
    check('找不到的端口标为待确认', bList.every((c) => c.serial.pathPending === true))
    check(
      '待确认连接保留原端口号',
      bList.map((c) => c.serial.path).sort().join() === 'COM11,COM9',
      bList.map((c) => c.serial.path).join()
    )

    /*
     * 再导一次（skip 模式）：三条与已有记录重复，全部跳过。
     * 预览与导入必须同口径：按 USB 身份重映射后的端口（COM3 → COM7）也应算作重复；
     * pendingPorts 统计的是「导入后还要用户重选端口」的条数 ——
     * 被跳过的根本没落库，算进去就会在 UI 上提示重选一个不存在的连接。
     */
    const pvAgain = await F.previewImport(fSerial)
    check('重复预览按解析后的端口识别全部 3 条重复', pvAgain.duplicates === 3, JSON.stringify(pvAgain))
    const rAgain = await F.applyImport(fSerial, undefined, 'skip')
    check('重复导入全部跳过', rAgain.added === 0 && rAgain.skipped === 3, JSON.stringify(rAgain))
    check('跳过模式下不再统计待确认端口', rAgain.pendingPorts === 0, `实际 ${rAgain.pendingPorts}`)

    // 串口参数非法：必须计入 invalid，而不是被当成「缺 host」的坏 SSH 丢掉
    const fBadSerial = bad(
      'serial',
      JSON.stringify({
        format: 'ssh-workbench-connections',
        version: 1,
        encrypted: false,
        payload: {
          connections: [
            { ref: 'a', name: '好串口', kind: 'serial', serial: { path: 'COM1', baudRate: 9600 } },
            { ref: 'b', name: '坏波特率', kind: 'serial', serial: { path: 'COM2', baudRate: 0 } },
            { ref: 'c', name: '缺端口', kind: 'serial', serial: { baudRate: 115200 } }
          ],
          keys: {}
        }
      })
    )
    const pvBadS = await F.previewImport(fBadSerial)
    check('串口参数非法计入 invalid', pvBadS.count === 1 && pvBadS.invalid === 2, JSON.stringify({ count: pvBadS.count, invalid: pvBadS.invalid }))
    await F.applyImport(fBadSerial, undefined, 'skip')
    const good = (await F.listConnections()).find((c) => c.name === '好串口')
    check(
      '缺省串口参数补齐',
      good.serial.dataBits === 8 &&
        good.serial.stopBits === 1 &&
        good.serial.parity === 'none' &&
        good.serial.flowControl === 'none' &&
        good.serial.charset === 'utf-8' &&
        good.serial.newline === 'cr' &&
        good.serial.autoReset === false,
      JSON.stringify(good.serial)
    )
    // 发送节奏默认关闭：老导出文件里没有这两个字段，导入后必须是 0 而不是 NaN
    check(
      '缺省发送节奏为 0',
      good.serial.charDelayMs === 0 && good.serial.lineDelayMs === 0,
      JSON.stringify(good.serial)
    )

    /* ---- 串口发送节奏：导出 / 导入收敛 ---- */
    const fPacing = bad(
      'serial-pacing',
      JSON.stringify({
        format: 'ssh-workbench-connections',
        version: 1,
        encrypted: false,
        payload: {
          connections: [
            { ref: 'a', name: '节奏-正常', kind: 'serial', serial: { path: 'COM1', baudRate: 115200, charDelayMs: 5, lineDelayMs: 100 } },
            { ref: 'b', name: '节奏-越界', kind: 'serial', serial: { path: 'COM2', baudRate: 115200, charDelayMs: 9999, lineDelayMs: 5000 } },
            { ref: 'c', name: '节奏-脏值', kind: 'serial', serial: { path: 'COM3', baudRate: 115200, charDelayMs: 'abc', lineDelayMs: -1 } },
            { ref: 'd', name: '节奏-小数', kind: 'serial', serial: { path: 'COM4', baudRate: 115200, charDelayMs: 7.9, lineDelayMs: 12.4 } }
          ],
          keys: {}
        }
      })
    )
    const pvP = await F.previewImport(fPacing)
    check('发送节奏不影响合法性', pvP.count === 4 && pvP.invalid === 0, JSON.stringify({ count: pvP.count, invalid: pvP.invalid }))
    await F.applyImport(fPacing, undefined, 'skip')
    const paced = byName(await F.listConnections())
    const ok = paced.get('节奏-正常')
    check('合法节奏原样保留', ok.serial.charDelayMs === 5 && ok.serial.lineDelayMs === 100, JSON.stringify(ok.serial))
    const clamped = paced.get('节奏-越界')
    check(
      '越界节奏收敛到上限',
      clamped.serial.charDelayMs === 100 && clamped.serial.lineDelayMs === 2000,
      JSON.stringify(clamped.serial)
    )
    const dirty = paced.get('节奏-脏值')
    check('脏节奏当 0', dirty.serial.charDelayMs === 0 && dirty.serial.lineDelayMs === 0, JSON.stringify(dirty.serial))
    const frac = paced.get('节奏-小数')
    check('小数向下取整', frac.serial.charDelayMs === 7 && frac.serial.lineDelayMs === 12, JSON.stringify(frac.serial))

    // 节奏必须跟着导出走，否则换台电脑重导就静默丢了
    const fPacingOut = path.join(work, 'serial-pacing.swconn')
    await F.exportConnectionsToFile(fPacingOut, { includeSecrets: false })
    const rawPacing = fs.readFileSync(fPacingOut, 'utf8')
    check(
      '导出文件带发送节奏',
      rawPacing.includes('"charDelayMs"') && rawPacing.includes('"lineDelayMs"'),
      rawPacing.slice(0, 200)
    )
  }

  /* ================= 规模：3000 条 ================= */
  const S = machine('S')
  const sKey = path.join(S.dir, 'k')
  fs.writeFileSync(sKey, keyData)
  const sConns = Array.from({ length: 3000 }, (_, i) => ({
    id: `s${i}`,
    name: `设备-${i}`,
    host: '192.168.1.200',
    port: 10000 + i,
    username: 'root',
    authType: i % 2 ? 'privateKey' : 'password',
    privateKeyPath: i % 2 ? sKey : undefined,
    group: `G${i % 30}`,
    tags: [],
    createdAt: 1,
    updatedAt: 1
  }))
  await S.bulkUpsertConnections(sConns)
  for (const c of sConns.filter((c) => c.authType === 'password').slice(0, 50)) {
    await S.saveConnection({ ...c, password: `p${c.id}` })
  }
  const fBig = path.join(work, 'big.swconn')
  let t = Date.now()
  const eBig = await S.exportConnectionsToFile(fBig, { includeSecrets: true, passphrase: 'bigpass' })
  const tExport = Date.now() - t
  const T = machine('T')
  t = Date.now()
  const rBig = await T.applyImport(fBig, 'bigpass', 'skip')
  const tImport = Date.now() - t
  check('3000 条导出', eBig.count === 3000 && eBig.keyCount === 1)
  check('3000 条导入', rBig.added === 3000, JSON.stringify(rBig))
  const tl = await T.listConnections()
  check('3000 条落盘', tl.length === 3000)
  check('抽查密码', (await T.getSecret(tl.find((c) => c.name === '设备-0').id)).password === 'ps0')
  console.log(`3000 条：导出 ${tExport}ms，导入 ${tImport}ms，文件 ${(fs.statSync(fBig).size / 1024).toFixed(0)}KB`)

  fs.rmSync(work, { recursive: true, force: true })
  fs.rmSync(bundle, { force: true })
  fs.rmSync(stub, { force: true })
  console.log(`通过 ${pass}  失败 ${fail}`)
  fails.forEach((f) => console.log('  ✗ ' + f))
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.log('测试中断：' + (e && e.stack))
  process.exit(2)
})
