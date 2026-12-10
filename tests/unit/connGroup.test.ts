import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, Connection } from '@shared/types'
import { groupConnections } from '@/stores/connection/search'

const ROOT = join(__dirname, '../..')

/** 单文件直读（对应原脚本里 repoSrc / fallbackSrc 的 fs.readFileSync） */
function readSource(relPath: string): string {
  return readFileSync(join(ROOT, relPath), 'utf8')
}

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

function conn(id: string, group: string, extra: Partial<Connection> = {}): Connection {
  return {
    id,
    name: `设备-${id}`,
    host: '10.42.42.200',
    port: 22,
    username: 'root',
    authType: 'password',
    group,
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    ...extra
  }
}

describe('connGroup', () => {
  describe('static assertions', () => {
    it('AppSettings 声明 connectionGroupCollapsed', () => {
      const src = readModuleSource(ROOT, 'src/shared/types.ts')
      expect(src).toMatch(/connectionGroupCollapsed\?:\s*Record<string,\s*boolean>/)
    })

    it('主进程 DEFAULT_SETTINGS 与 mergeSettings 补齐 connectionGroupCollapsed', () => {
      const src = readSource('src/main/store/repo/settings.ts')
      expect(src).toMatch(/connectionGroupCollapsed:\s*\{\}/)
      expect(src).toMatch(/connectionGroupCollapsed:\s*patch\.connectionGroupCollapsed\s*\?\?\s*base\.connectionGroupCollapsed/)
    })

    it('渲染层 FALLBACK 补齐 connectionGroupCollapsed', () => {
      const src = readSource('src/renderer/src/stores/settingsStore.ts')
      expect(src).toMatch(/connectionGroupCollapsed:\s*\{\}/)
    })

    it('侧栏直接订阅 settings.connectionGroupCollapsed', () => {
      const src = readModuleSource(ROOT, 'src/renderer/src/components/connections/ConnectionSidebar.tsx')
      expect(src).toMatch(/settings\.connectionGroupCollapsed/)
    })
  })

  describe('空分组可见性', () => {
    it('没有空分组登记时只出现有连接的分组', () => {
      const list = [conn('a', '机器人'), conn('b', '机器人')]
      const g1 = groupConnections(list, '', [], [])
      expect(g1.length).toBe(1)
      expect(g1[0].group).toBe('机器人')
    })

    it('登记的空分组会出现在列表里', () => {
      const list = [conn('a', '机器人'), conn('b', '机器人')]
      const g2 = groupConnections(list, '', ['充电桩', '机器人'], [])
      expect(g2.length).toBe(2)
      expect(g2.some(g => g.group === '充电桩')).toBe(true)
    })

    it('空分组 items 为空数组', () => {
      const list = [conn('a', '机器人'), conn('b', '机器人')]
      const g2 = groupConnections(list, '', ['充电桩', '机器人'], [])
      const empty = g2.find(g => g.group === '充电桩')
      expect(empty).toBeDefined()
      expect(Array.isArray(empty?.items)).toBe(true)
      expect(empty?.items.length).toBe(0)
    })
  })

  describe('搜索行为', () => {
    it('搜索时不冒出空分组', () => {
      const list = [conn('a', '机器人'), conn('b', '充电桩')]
      const res = groupConnections(list, '设备-a', ['空组1', '空组2'], [])
      expect(res.every(g => g.items.length > 0)).toBe(true)
    })

    it('命中的分组被保留', () => {
      const list = [conn('a', '机器人'), conn('b', '充电桩')]
      const res = groupConnections(list, '设备-a', ['空组1', '空组2'], [])
      expect(res.length).toBe(1)
      expect(res[0].group).toBe('机器人')
    })

    it('无命中时返回空列表', () => {
      const list = [conn('a', '机器人'), conn('b', '充电桩')]
      const miss = groupConnections(list, '不存在的关键字', ['空组1'], [])
      expect(miss.length).toBe(0)
    })
  })

  describe('分组排序', () => {
    it('无自定义顺序时按名称排序', () => {
      const list = [conn('a', 'B组'), conn('b', 'A组'), conn('c', 'C组')]
      const noOrder = groupConnections(list, '', [], [])
      const names = noOrder.map(g => g.group)
      expect(names).toEqual(['A组', 'B组', 'C组'])
    })

    it('自定义顺序优先，未登记的分组排最后', () => {
      const list = [conn('a', 'B组'), conn('b', 'A组'), conn('c', 'C组')]
      const withOrder = groupConnections(list, '', [], ['C组', 'A组'])
      const names = withOrder.map(g => g.group)
      expect(names).toEqual(['C组', 'A组', 'B组'])
    })
  })

  describe('组内按最近使用排序', () => {
    it('最近使用的排最前，从未使用的排最后', () => {
      const list = [
        conn('old', 'G', { lastUsedAt: 1000 }),
        conn('new', 'G', { lastUsedAt: 9000 }),
        conn('never', 'G')
      ]
      const res = groupConnections(list, '', [], [])
      const ids = res[0].items.map(c => c.id)
      expect(ids).toEqual(['new', 'old', 'never'])
    })
  })

  describe('重命名 / 删除分组的语义（复刻主进程规则）', () => {
    it('重命名迁移整组连接', () => {
      const list = [conn('a', '旧名'), conn('b', '旧名'), conn('c', '别的组')]
      const renamed = list.map(c => ((c.group || '默认') === '旧名' ? { ...c, group: '新名' } : c))
      expect(renamed.filter(c => c.group === '新名').length).toBe(2)
    })

    it('其他分组不受影响', () => {
      const list = [conn('a', '旧名'), conn('b', '旧名'), conn('c', '别的组')]
      const renamed = list.map(c => ((c.group || '默认') === '旧名' ? { ...c, group: '新名' } : c))
      expect(renamed.filter(c => c.group === '别的组').length).toBe(1)
    })

    it('旧名称不再存在于任何连接', () => {
      const list = [conn('a', '旧名'), conn('b', '旧名'), conn('c', '别的组')]
      const renamed = list.map(c => ((c.group || '默认') === '旧名' ? { ...c, group: '新名' } : c))
      expect(renamed.every(c => c.group !== '旧名')).toBe(true)
    })

    it('删除分组连带移除其下连接', () => {
      const list = [conn('a', '旧名'), conn('b', '旧名'), conn('c', '别的组')]
      const renamed = list.map(c => ((c.group || '默认') === '旧名' ? { ...c, group: '新名' } : c))
      const deleted = renamed.filter(c => c.group !== '新名')
      expect(deleted.length).toBe(1)
      expect(deleted[0].group).toBe('别的组')
    })

    it('目标分组名已存在时判定为冲突', () => {
      const renamed = [conn('a', '新名'), conn('b', '新名'), conn('c', '别的组')]
      const exists = (g: string, conns: Connection[], saved: string[]): boolean =>
        conns.some(c => (c.group || '默认') === g) || saved.includes(g)
      expect(exists('别的组', renamed, [])).toBe(true)
    })

    it('目标分组名未占用时判定为可改名', () => {
      const renamed = [conn('a', '新名'), conn('b', '新名'), conn('c', '别的组')]
      const exists = (g: string, conns: Connection[], saved: string[]): boolean =>
        conns.some(c => (c.group || '默认') === g) || saved.includes(g)
      expect(exists('全新组', renamed, [])).toBe(false)
    })
  })

  describe('边界值', () => {
    it('空连接列表 + 空分组 = 空结果', () => {
      expect(groupConnections([], '', [], []).length).toBe(0)
    })

    it('空连接列表 + 有登记分组 = 显示空分组', () => {
      expect(groupConnections([], '', ['X'], []).length).toBe(1)
    })

    it('group 为空字符串时归入「默认」', () => {
      const res = groupConnections([conn('a', '')], '', [], [])
      expect(res[0].group).toBe('默认')
    })

    it('关键字前后空格被忽略', () => {
      expect(groupConnections([conn('a', '机器人')], '  设备-a  ', [], []).length).toBe(1)
    })

    it('重复登记的分组名不会产生重复分组', () => {
      const dup = groupConnections([conn('a', 'G')], '', ['G', 'G'], [])
      expect(dup.length).toBe(1)
    })
  })

  describe('压测：千级连接聚合性能', () => {
    it('20000 条连接聚合在 200ms 内完成', () => {
      const N = 20000
      const big: Connection[] = []
      for (let i = 0; i < N; i++) {
        big.push(conn('id' + i, '分组-' + (i % 50)))
      }
      const t0 = process.hrtime.bigint()
      const res = groupConnections(big, '', [], [])
      const t1 = process.hrtime.bigint()
      const ms = Number(t1 - t0) / 1e6
      expect(ms).toBeLessThan(200)
      expect(res.length).toBe(50)
      const total = res.reduce((n, g) => n + g.items.length, 0)
      expect(total).toBe(N)
    })

    it('关键字搜索在 200ms 内完成', () => {
      const N = 20000
      const big: Connection[] = []
      for (let i = 0; i < N; i++) {
        big.push(conn('id' + i, '分组-' + (i % 50)))
      }
      const t2 = process.hrtime.bigint()
      const searched = groupConnections(big, 'id123', [], [])
      const t3 = process.hrtime.bigint()
      const ms2 = Number(t3 - t2) / 1e6
      expect(ms2).toBeLessThan(200)
      expect(searched.reduce((n, g) => n + g.items.length, 0)).toBeGreaterThan(0)
    })

    it('整组重命名在 100ms 内完成', () => {
      const N = 20000
      const big: Connection[] = []
      for (let i = 0; i < N; i++) {
        big.push(conn('id' + i, '分组-' + (i % 50)))
      }
      const t4 = process.hrtime.bigint()
      const migrated = big.map(c => (c.group === '分组-0' ? { ...c, group: '改过的组' } : c))
      const t5 = process.hrtime.bigint()
      const ms3 = Number(t5 - t4) / 1e6
      const moved = migrated.filter(c => c.group === '改过的组').length
      expect(moved).toBe(N / 50)
      expect(ms3).toBeLessThan(100)
    })
  })

  describe('分组折叠状态持久化、改名迁移与删除清理（真源码）', () => {
    let persistedSettings: AppSettings
    let setCalls: Partial<AppSettings>[]
    let gateResolve: ((done: () => void) => void) | null

    beforeEach(() => {
      persistedSettings = {
        theme: 'light',
        colorTheme: 'vscode',
        terminal: {
          fontFamily: 'monospace',
          fontSize: 13.5,
          lineHeight: 1.35,
          cursorStyle: 'block',
          cursorBlink: true,
          scrollback: 3000
        },
        commandPanelPosition: 'right',
        latencyProbe: true,
        downloadDir: '',
        autoLog: true,
        logPlainText: true,
        logTimestamp: true,
        dangerPatterns: [],
        strictHostKey: true,
        connectionGroups: ['G1', 'G2', 'G3'],
        connectionGroupOrder: ['G1', 'G2', 'G3'],
        connectionGroupColors: {},
        connectionGroupCollapsed: {}
      }
      setCalls = []
      gateResolve = null

      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        api: {
          settings: {
            get: async () => ({ ok: true, data: { ...persistedSettings } }),
            set: async (patch: Partial<AppSettings>) => {
              setCalls.push(JSON.parse(JSON.stringify(patch)))
              if (gateResolve) {
                await new Promise<void>((r) => {
                  const prev = gateResolve
                  gateResolve = null
                  if (prev) prev(r)
                })
              }
              persistedSettings = { ...persistedSettings, ...patch }
              return { ok: true, data: JSON.parse(JSON.stringify(persistedSettings)) }
            }
          },
          conn: {
            list: async () => ({ ok: true, data: [] }),
            renameGroup: async () => ({ ok: true, data: 1 }),
            deleteGroup: async () => ({ ok: true, data: 1 })
          }
        }
      })

      vi.stubGlobal('document', {
        documentElement: {
          classList: { toggle: () => {} },
          style: { setProperty: () => {} }
        }
      })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('连点后本地乐观状态同时保留 G1=true 与 G2=false', async () => {
      const { useConnectionStore } = await import('@/stores/connectionStore')
      const { useSettingsStore } = await import('@/stores/settingsStore')
      useSettingsStore.setState({ settings: JSON.parse(JSON.stringify(persistedSettings)), loaded: true })

      // 用对象承载：闭包内赋值的 let 会被 TS 控制流收窄成 never，导致 "not callable"
      const gate: { release: (() => void) | null } = { release: null }
      gateResolve = (done) => { gate.release = done }

      useConnectionStore.getState().toggleGroup('G1', false)
      useConnectionStore.getState().toggleGroup('G2', true)

      const collapsed = useSettingsStore.getState().settings.connectionGroupCollapsed
      expect(collapsed?.G1).toBe(true)
      expect(collapsed?.G2).toBe(false)

      gate.release?.()
      await new Promise(r => setTimeout(r, 30))
    })

    it('串行合并落盘后 G1=true 与 G2=false 全部持久化', async () => {
      const { useConnectionStore } = await import('@/stores/connectionStore')
      const { useSettingsStore } = await import('@/stores/settingsStore')
      useSettingsStore.setState({ settings: JSON.parse(JSON.stringify(persistedSettings)), loaded: true })

      // 用对象承载：闭包内赋值的 let 会被 TS 控制流收窄成 never，导致 "not callable"
      const gate: { release: (() => void) | null } = { release: null }
      gateResolve = (done) => { gate.release = done }

      useConnectionStore.getState().toggleGroup('G1', false)
      useConnectionStore.getState().toggleGroup('G2', true)

      gate.release?.()
      await new Promise(r => setTimeout(r, 30))

      expect(persistedSettings.connectionGroupCollapsed?.G1).toBe(true)
      expect(persistedSettings.connectionGroupCollapsed?.G2).toBe(false)
    })

    it('renameGroup 成功迁移折叠状态键且移除旧键', async () => {
      const { useConnectionStore } = await import('@/stores/connectionStore')
      const { useSettingsStore } = await import('@/stores/settingsStore')
      useSettingsStore.setState({ settings: JSON.parse(JSON.stringify(persistedSettings)), loaded: true })

      useConnectionStore.getState().toggleGroup('G1', false)
      await new Promise(r => setTimeout(r, 30))

      const renamedOk = await useConnectionStore.getState().renameGroup('G1', 'G1-新')
      expect(renamedOk).toBe(true)
      expect(persistedSettings.connectionGroupCollapsed?.['G1-新']).toBe(true)
      expect('G1' in (persistedSettings.connectionGroupCollapsed ?? {})).toBe(false)
    })

    it('deleteGroup 清理已删分组的折叠状态键', async () => {
      const { useConnectionStore } = await import('@/stores/connectionStore')
      const { useSettingsStore } = await import('@/stores/settingsStore')
      useSettingsStore.setState({ settings: JSON.parse(JSON.stringify(persistedSettings)), loaded: true })

      useConnectionStore.getState().toggleGroup('G1', false)
      await new Promise(r => setTimeout(r, 30))

      const renamedOk = await useConnectionStore.getState().renameGroup('G1', 'G1-新')
      expect(renamedOk).toBe(true)

      const delCount = await useConnectionStore.getState().deleteGroup('G1-新')
      expect(delCount).toBe(1)
      expect('G1-新' in (persistedSettings.connectionGroupCollapsed ?? {})).toBe(false)
    })

    it('setOnlyGroup 自动展开 G3 并落盘', async () => {
      const { useConnectionStore } = await import('@/stores/connectionStore')
      const { useSettingsStore } = await import('@/stores/settingsStore')
      useSettingsStore.setState({ settings: JSON.parse(JSON.stringify(persistedSettings)), loaded: true })

      useConnectionStore.getState().setOnlyGroup('G3')
      await new Promise(r => setTimeout(r, 20))
      expect(persistedSettings.connectionGroupCollapsed?.G3).toBe(false)
    })
  })
})
