'use strict'

const fs = require('node:fs')
const path = require('node:path')

const DEFAULT_EXTS = new Set(['.ts', '.tsx', '.rs'])

function toPosix(relPath) {
  return relPath.replace(/\\/g, '/')
}

function addFile(root, absFile, out, seen) {
  const realAbs = fs.realpathSync.native ? fs.realpathSync.native(absFile) : fs.realpathSync(absFile)
  const key = realAbs.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  out.add(toPosix(path.relative(root, realAbs)))
}

function walkDir(root, absDir, exts, out, seen) {
  let entries
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const full = path.join(absDir, entry.name)
    if (entry.isDirectory()) {
      walkDir(root, full, exts, out, seen)
    } else if (entry.isFile() && exts.has(path.extname(entry.name))) {
      addFile(root, full, out, seen)
    }
  }
}

function candidateSplitDirs(relFile) {
  const dir = path.dirname(relFile)
  const ext = path.extname(relFile)
  const base = path.basename(relFile, ext)
  if (!base || base === 'index' || base === 'mod') return []

  const names = new Set([base])
  const camel = base[0].toLowerCase() + base.slice(1)
  names.add(camel)
  if (base.endsWith('Store') && base.length > 5) {
    const stripped = base.slice(0, -5)
    names.add(stripped[0].toLowerCase() + stripped.slice(1))
  }

  return Array.from(names).map((name) => path.join(dir, name))
}

function collectModuleFiles(root, relFile, extraDirs = []) {
  const out = new Set()
  const seen = new Set()
  const ext = path.extname(relFile)
  const exts = ext === '.rs' ? new Set(['.rs']) : DEFAULT_EXTS

  const primaryAbs = path.resolve(root, relFile)
  if (fs.existsSync(primaryAbs)) {
    const st = fs.statSync(primaryAbs)
    if (st.isFile()) {
      addFile(root, primaryAbs, out, seen)
    } else if (st.isDirectory()) {
      walkDir(root, primaryAbs, exts, out, seen)
    }
  }

  // 大文件拆分后，原入口文件可能只剩壳或转为同名子目录，按约定自动并入子模块
  for (const cand of candidateSplitDirs(relFile)) {
    const candAbs = path.resolve(root, cand)
    if (fs.existsSync(candAbs) && fs.statSync(candAbs).isDirectory()) {
      walkDir(root, candAbs, exts, out, seen)
    }
  }

  const extras = Array.isArray(extraDirs) ? extraDirs : extraDirs ? [extraDirs] : []
  for (const extra of extras) {
    const extraAbs = path.resolve(root, extra)
    if (!fs.existsSync(extraAbs)) continue
    const st = fs.statSync(extraAbs)
    if (st.isFile()) {
      addFile(root, extraAbs, out, seen)
    } else if (st.isDirectory()) {
      walkDir(root, extraAbs, DEFAULT_EXTS, out, seen)
    }
  }

  return Array.from(out).sort()
}

function readModuleSource(root, relFile, extraDirs = []) {
  const files = collectModuleFiles(root, relFile, extraDirs)
  if (files.length === 0) {
    throw new Error(`readModuleSource: 找不到模块或目录 ${relFile}`)
  }
  return files.map((file) => fs.readFileSync(path.resolve(root, file), 'utf8')).join('\n')
}

module.exports = {
  collectModuleFiles,
  readModuleSource,
}
